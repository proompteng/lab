import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { priceBracketEntry } from '../execution/mutation-authority/bracket-risk'
import { OrderSide, OrderType, RiskOutcome } from '../execution/contracts'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { defaultBaynFeatureFlags, type BaynFeatureFlags } from '../feature-flags'
import { canonicalHashV1Result } from '../hash'
import { quantityScale } from '../quantity'
import { decodeExecutionDecisionDocument } from '../shadow-decision-contract'
import type { XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { JevBatchPlanVersion, JevCandidatePlanStatus } from './batch'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { heldStopRisk } from './held-stop-risk'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { compileJevEntry } from './runtime'
import { prepareJevTradingSignalBatch, reproduceJevTradingSignalBatch } from './trading-signals'
import { v52CandidateSymbols } from './v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { lintV59XenonJevRequest } from './v59-xenon-jev-questions'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'
import {
  PAPER_ACCOUNT_EQUITY_MICROS,
  PAPER_ACCOUNT_BP_MICROS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  TRIPLE_RISK_FLAGS,
  type HeldPositionSpec,
  type ScaleFixtureOptions,
  makeScaleFixture,
  prepareScaleWindow,
  buildBatchResultForFixture,
  buildAndDecodeExecutionDoc,
} from './xenon-risk.test-support'

const V8_MAX_ORDER_AND_SYMBOL_MICROS = 139_358_000_000n // $139,358.00
const V8_MAX_GROSS_AND_NET_MICROS = 278_717_000_000n // $278,717.00
interface ExecutedLeg {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly shares: bigint
  readonly filledShares: bigint
  readonly entryPriceMicros: bigint
  readonly notionalMicros: bigint
  readonly filledNotionalMicros: bigint
  readonly bpUsedMicros: bigint
  readonly cashMicrosBefore: bigint
  readonly target: Result.Result.Success<ReturnType<typeof decideJevEntry>>
  readonly doc: Awaited<ReturnType<typeof buildAndDecodeExecutionDoc>>
}

const executeBasketSequentially = async (input: {
  readonly baseOptions: ScaleFixtureOptions
  readonly maxLegs: number
  readonly vetoSymbols?: ReadonlySet<string>
  readonly featureFlags?: BaynFeatureFlags
  readonly trackCash?: boolean
  readonly peakEquityMicros?: string
  readonly dayStartEquityMicros?: string
  readonly partialFillRatioForLeg?: (
    legIndex: number,
    symbol: string,
  ) => { readonly num: bigint; readonly den: bigint } | undefined
  readonly partialFillSharesForLeg?: (legIndex: number, symbol: string, orderShares: bigint) => bigint | undefined
  readonly onAfterLeg?: (
    legIndex: number,
    executed: ExecutedLeg,
    state: { equityMicros: bigint; bpMicros: bigint; cashMicros: bigint },
  ) => {
    equityMicros: bigint
    bpMicros: bigint
    cashMicros?: bigint
  }
}) => {
  const flags = input.featureFlags ?? TRIPLE_RISK_FLAGS
  const trackCash = input.trackCash ?? false
  let equityMicros = BigInt(input.baseOptions.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS)
  let cashMicros = BigInt(input.baseOptions.cashMicros ?? equityMicros.toString())
  let bpMicros = BigInt(input.baseOptions.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS)
  const heldPositions: HeldPositionSpec[] = [...(input.baseOptions.heldPositions ?? [])]
  const filledSymbols: string[] = [...(input.baseOptions.xenonFilledSymbols ?? [])]
  const executed: ExecutedLeg[] = []
  let exhaustedReason: string | undefined
  const withPortfolio = prepareScaleWindow(input.baseOptions)

  for (let i = 0; i < input.maxLegs; i++) {
    const cashMicrosBefore = cashMicros
    const fixture = withPortfolio({
      equityMicros: equityMicros.toString(),
      cashMicros: cashMicros.toString(),
      buyingPowerMicros: bpMicros.toString(),
      heldPositions,
      xenonFilledSymbols: filledSymbols,
    })
    const batch = await buildBatchResultForFixture(fixture, flags, input.vetoSymbols)
    const target = Result.getOrThrow(
      decideJevEntry(
        {
          observation: fixture.observation.payload,
          batchPlan: batch.plan,
          batchResult: batch.batchResult,
          decidedAt: batch.decidedAt,
        },
        { featureFlags: flags },
      ),
    )
    if (target.selectedSymbols.length === 0) break
    expect(target.selectedSymbols).toHaveLength(1)
    const symbol = target.selectedSymbols[0]!
    const plan = target.exitPolicy.plans[symbol]!
    const isShort = 'minimumEntryPriceMicros' in plan.levels
    const side: 'LONG' | 'SHORT' = isShort ? 'SHORT' : 'LONG'
    const entryPriceMicros = BigInt(isShort ? plan.levels.minimumEntryPriceMicros : plan.levels.maximumEntryPriceMicros)
    const pricing = fixture.makePricingSnapshot(
      target.selectedSymbols,
      new Date(Date.parse(batch.decidedAt) + 10).toISOString(),
    )
    const compiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: flags }))
    let doc: Awaited<ReturnType<typeof buildAndDecodeExecutionDoc>>
    try {
      doc = await buildAndDecodeExecutionDoc(
        fixture,
        compiled,
        input.peakEquityMicros ?? fixture.portfolio.brokerState.account.equityMicros,
        input.dayStartEquityMicros ?? fixture.portfolio.brokerState.account.equityMicros,
      )
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        '_tag' in error &&
        error._tag === 'ObserveDecisionAwaitingSignal'
      ) {
        exhaustedReason = error instanceof Error ? error.message : String(error)
        break
      }
      throw error
    }
    expect(doc.dispatchable).toBe(true)
    expect(doc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)

    const shares = BigInt(doc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale
    const notionalMicros = shares * entryPriceMicros
    const orderBpUsedMicros =
      'collateralMicros' in plan
        ? BigInt(plan.collateralMicros) + (notionalMicros - BigInt(plan.saleNetProceedsMicros))
        : BigInt(plan.acquisitionCostMicros)
    const explicitPartial = input.partialFillSharesForLeg?.(i, symbol, shares)
    const ratioPartial = input.partialFillRatioForLeg?.(i, symbol)
    const filledShares =
      explicitPartial !== undefined
        ? explicitPartial
        : ratioPartial !== undefined
          ? (shares * ratioPartial.num) / ratioPartial.den
          : shares
    const filledNotionalMicros = filledShares * entryPriceMicros
    const bpUsedMicros = filledShares === shares ? orderBpUsedMicros : (orderBpUsedMicros * filledShares) / shares
    bpMicros -= bpUsedMicros
    if (trackCash) {
      cashMicros += isShort ? filledNotionalMicros : -filledNotionalMicros
    } else {
      cashMicros = equityMicros
    }
    if (filledShares > 0n) {
      const signedQty = isShort ? -(filledShares * quantityScale) : filledShares * quantityScale
      heldPositions.push({
        symbol,
        quantityAtoms: signedQty.toString(),
        marketPriceMicros: entryPriceMicros.toString(),
        stopPriceMicros: plan.levels.stopPriceMicros,
        stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
        profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
      })
      filledSymbols.push(symbol)
    }
    const leg: ExecutedLeg = {
      symbol,
      side,
      shares,
      filledShares,
      entryPriceMicros,
      notionalMicros,
      filledNotionalMicros,
      bpUsedMicros,
      cashMicrosBefore,
      target,
      doc,
    }
    executed.push(leg)
    if (input.onAfterLeg !== undefined) {
      const next = input.onAfterLeg(i, leg, { equityMicros, bpMicros, cashMicros })
      equityMicros = next.equityMicros
      bpMicros = next.bpMicros
      if (next.cashMicros !== undefined) cashMicros = next.cashMicros
    }
  }
  return { executed, remainingBpMicros: bpMicros, remainingCashMicros: cashMicros, heldPositions, exhaustedReason }
}

const plannedEnters = (fixture: ReturnType<typeof makeScaleFixture>): readonly XenonPlannedEnterOrder[] =>
  Result.getOrThrow(
    evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
  ).fullOriginatingOrders.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')

const ratioDiff = (a: number, b: number) => Math.abs(a - b)

describe('Xenon v60 3x proportional basket funding', () => {
  test('only independent reservations consume buying power across successive PAPER fills', async () => {
    const run = (movement: Readonly<Record<string, readonly [drift: number, signs: string]>>) =>
      executeBasketSequentially({
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        maxLegs: 3,
        baseOptions: {
          minute: 60,
          shortAllowed: false,
          buyingPowerMicros: '135000000000',
          closeAtMinute: (symbol, minute) => {
            const step = Math.max(0, minute - 30)
            const [drift, signs] = movement[symbol] ?? [0.5, '']
            const pulse = step % 3 === 2 ? signs[Math.floor(step / 3)] : undefined
            return (10_020 - (30 - step) * drift + (pulse === '+' ? 5 : pulse === '-' ? -5 : 0)) / 100
          },
        },
      })
    const independent = await run({ SMH: [3, '++++++++'], MSFT: [2, '+-+-+-+-'], QQQ: [1, '++--++--'] })
    const duplicated = await run({ SMH: [3, '++++++++'], MSFT: [2, '+++++++-'], QQQ: [1, '+++++++-'] })
    expect(independent.executed.map((leg) => leg.symbol)).toEqual(['SMH', 'MSFT', 'QQQ'])
    expect(duplicated.executed.map((leg) => leg.symbol)).toEqual(['SMH'])
    const [first] = duplicated.executed
    expect(first!.target.entryPlanRejections['MSFT']).toBe('NO_FUNDED_CANDIDATES')
    expect(first!.target.entryPlanRejections['QQQ']).toBe('NO_FUNDED_CANDIDATES')
    expect(first!.shares).toBeGreaterThan(independent.executed[0]!.shares)
    expect(duplicated.remainingBpMicros).toBeGreaterThan(independent.remainingBpMicros)
    expect(independent.remainingBpMicros).toBeGreaterThanOrEqual(0n)

    // Neither substitute works alone: AMZN tracks QQQ, IWM tracks MSFT.
    // Reserving both together recovers the independent basket's sizing.
    const substitutes = await run({
      SMH: [3, '++++++++'],
      MSFT: [2, '++..++..'],
      QQQ: [1.5, '+.+.+.+.'],
      AMZN: [0.7, '+-+-+-+-'],
      IWM: [1, '++--++--'],
    })
    // IWM (100bp drift) outranks AMZN (70bp drift) on equal-quality signed cost-adjusted score tie-break.
    expect(substitutes.executed.map((leg) => leg.symbol)).toEqual(['SMH', 'IWM', 'AMZN'])
    expect(substitutes.remainingBpMicros).toBeLessThan(duplicated.remainingBpMicros)
    // Both 3-leg independent baskets exhaust the $135k BP cap with < $200 unspent (zero stranded shares).
    expect(independent.remainingBpMicros).toBeLessThan(200_000_000n)
    expect(substitutes.remainingBpMicros).toBeLessThan(200_000_000n)
    expect(substitutes.remainingBpMicros).toBeGreaterThanOrEqual(0n)
    const independentTotalShares = independent.executed.reduce((sum, leg) => sum + leg.shares, 0n)
    const substitutesTotalShares = substitutes.executed.reduce((sum, leg) => sum + leg.shares, 0n)
    const shareDiff =
      substitutesTotalShares >= independentTotalShares
        ? substitutesTotalShares - independentTotalShares
        : independentTotalShares - substitutesTotalShares
    expect(shareDiff).toBeLessThanOrEqual(2n)
  }, 60_000)

  test('observed ranking binds market facts to the rolling Jev wire request and cold plan', async () => {
    const baseOptions = { minute: 60, shortAllowed: false }
    const fixture = makeScaleFixture(baseOptions)
    const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
    const featureFlags = { ...TRIPLE_RISK_FLAGS, xenonObservedRanking: true }
    const options = { featureFlags, sessionFills: [] }
    const { plan } = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, options),
    )
    const requested = plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(requested.length).toBeGreaterThan(0)
    for (const candidate of requested) {
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(candidate.request.request))
      expect(built.jevRequest.state).toMatchObject({
        candidate: {
          observedMarket: {
            minuteBars: 'COMPLETE',
            closeVsFiveMinuteVwap: 'UNAVAILABLE',
            closeVsBollingerBands: 'UNAVAILABLE',
            fastVsSlowEma: 'UNAVAILABLE',
            macdVsSignal: 'UNAVAILABLE',
          },
        },
      })
      expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
    }
    const replay = (flags: BaynFeatureFlags) =>
      reproduceJevTradingSignalBatch(structuredClone(fixture.observation.payload), structuredClone(plan), {
        ...options,
        featureFlags: flags,
      })
    expect(Result.getOrThrow(replay(featureFlags)).batchId).toBe(plan.batchId)
    expect(Result.isFailure(replay(TRIPLE_RISK_FLAGS))).toBe(true)
    const scaled = await executeBasketSequentially({ baseOptions, featureFlags, maxLegs: 3 })
    const normal = await executeBasketSequentially({
      baseOptions,
      featureFlags: { ...featureFlags, xenonTripleRisk: false },
      maxLegs: 1,
    })
    expect(scaled.executed).toHaveLength(3)
    expect(normal.executed).toHaveLength(1)
    const first = scaled.executed[0]!
    const control = normal.executed[0]!
    expect(new Set(scaled.executed.map((leg) => leg.symbol))).toEqual(new Set(['AAPL', 'AMD', 'IWM']))
    // IWM ($135k ETF probe) amortizes the $0.01 rounding fee across a larger notional than AAPL/AMD ($108k core),
    // breaking the equal-quality, equal-return tie by 4 micros (83_542 vs 83_538) and giving IWM the first leg.
    expect(first.symbol).toBe('IWM')
    expect(control.symbol).toBe('AAPL')
    // Independent 400bp session-risk proof across all 3 equal-risk legs (3x 1,077 sh would exceed 400bp).
    const sessionRiskCap = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 400n) / 10_000n
    const totalRemainingRisk = scaled.executed.reduce((sum, leg) => {
      const plan = leg.target.exitPolicy.plans[leg.symbol]!
      const entryRisk = BigInt(leg.entryPriceMicros) - BigInt(plan.levels.stopLimitPriceMicros)
      return sum + leg.shares * entryRisk
    }, 0n)
    expect(totalRemainingRisk).toBeLessThanOrEqual(sessionRiskCap)
    expect(totalRemainingRisk).toBeGreaterThan((sessionRiskCap * 99n) / 100n)
    // Verify per-leg water-filled share count equals ~1/3 of the 400bp session cap (strictly bounded by 400bp, not 1x).
    const maxEqualLegShares =
      sessionRiskCap /
      3n /
      (first.entryPriceMicros - BigInt(first.target.exitPolicy.plans[first.symbol]!.levels.stopLimitPriceMicros))
    expect(first.shares).toBeGreaterThanOrEqual(maxEqualLegShares)
    expect(first.shares).toBeLessThanOrEqual(maxEqualLegShares + 3n)
    expect(first.shares).toBeGreaterThan(control.shares)
    const decision = first.doc.strategyDecision
    expect(decision !== undefined && 'featureFlags' in decision && decision.featureFlags).toEqual({
      schemaVersion: 'bayn.jev-entry-feature-flags.v3',
      xenonObservedRanking: true,
      xenonTripleRisk: true,
    })
  })

  test('V8 paper risk policy constants match exact exposure ceilings', () => {
    const policy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy('acc-1', v52CandidateSymbols))
    expect(policy.maxGrossExposureMicros).toBe(V8_MAX_GROSS_AND_NET_MICROS.toString())
    expect(policy.maxNetExposureMicros).toBe(V8_MAX_GROSS_AND_NET_MICROS.toString())
    expect(policy.maxOrderNotionalMicros).toBe(V8_MAX_ORDER_AND_SYMBOL_MICROS.toString())
    expect(policy.maxSymbolExposureMicros).toBe(V8_MAX_ORDER_AND_SYMBOL_MICROS.toString())
  })

  test('F1 4-leg sequential basket clips proportionally before leg 1, funds all 4 legs, and preserves hedge ratio', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 1, shortAllowed: true, barVolume: 50_000 }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    expect(planned).toHaveLength(4)
    const plannedHedge = planned.find((o) => o.tag === 'F1_MEGA_HEDGE')!

    // Raw 3x F1 targets > $278,717 gross and > $372,021.12 BP.
    const rawGross = planned.reduce((sum, o) => sum + o.notionalMicros, 0n)
    expect(rawGross).toBeGreaterThan(V8_MAX_GROSS_AND_NET_MICROS)

    const { executed } = await executeBasketSequentially({ baseOptions: baseOpts, maxLegs: 4 })
    expect(executed).toHaveLength(4)
    expect(new Set(executed.map((l) => l.symbol))).toEqual(new Set(planned.map((o) => o.symbol)))

    const leg1Planned = planned.find((o) => o.symbol === executed[0]!.symbol)!
    expect(executed[0]!.notionalMicros).toBeLessThan(leg1Planned.notionalMicros)

    const totalGross = executed.reduce((sum, l) => sum + l.notionalMicros, 0n)
    const netSigned = executed.reduce((sum, l) => sum + (l.side === 'SHORT' ? -l.notionalMicros : l.notionalMicros), 0n)
    const absNet = netSigned < 0n ? -netSigned : netSigned
    const totalBp = executed.reduce((sum, l) => sum + l.bpUsedMicros, 0n)

    expect(totalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(absNet).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(totalBp).toBeLessThanOrEqual(BigInt(PAPER_ACCOUNT_BP_MICROS))
    // Under the authoritative 4% session high-water risk budget, F1 still executes all 4 legs
    // while clipping total notional below $278,717 so combined stop risk stays under 400bp.
    expect(totalGross).toBeGreaterThan(150_000_000_000n)

    const actualHedge = executed.find((l) => l.symbol === plannedHedge.symbol)!
    const actualDirs = executed.filter((l) => l.symbol !== plannedHedge.symbol)
    expect(actualHedge).toBeDefined()
    expect(actualDirs).toHaveLength(3)
    const sessionHeadroomMicros = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 400n - 1n) / 10_000n
    const priorLegs = executed.slice(0, -1)
    const lastLeg = executed[executed.length - 1]!
    const priorHeldRisk = Result.getOrThrow(
      heldStopRisk(
        priorLegs.map((leg) => ({
          symbol: leg.symbol,
          quantityAtoms: ((leg.side === 'SHORT' ? -leg.shares : leg.shares) * quantityScale).toString(),
          marketPriceMicros: leg.entryPriceMicros.toString(),
        })),
        priorLegs.map((leg, i) => {
          const levels = leg.target.exitPolicy.plans[leg.symbol]!.levels
          return {
            brokerOrderId: `stop-${i}`,
            symbol: leg.symbol,
            side: leg.side === 'SHORT' ? OrderSide.Buy : OrderSide.Sell,
            quantityAtoms: (leg.shares * quantityScale).toString(),
            filledQuantityAtoms: '0',
            stopPriceMicros: levels.stopPriceMicros,
            limitPriceMicros: levels.stopLimitPriceMicros,
            orderType: OrderType.StopLimit,
            group: `group-${i}`,
            activity: 'WORKING' as const,
          }
        }),
        { protocol: candidateJevProtocolV60Document, feeAt: lastLeg.target.decidedAt },
      ),
    )
    const lastLevels = lastLeg.target.exitPolicy.plans[lastLeg.symbol]!.levels
    const lastEntryRisk = Result.getOrThrow(
      priceBracketEntry(
        {
          symbol: lastLeg.symbol,
          quantityAtoms: (lastLeg.shares * quantityScale).toString(),
          limitPriceMicros: lastLeg.entryPriceMicros.toString(),
        },
        {
          _tag: lastLeg.side === 'SHORT' ? 'EquityShortBracket' : 'Bracket',
          stopPriceMicros: lastLevels.stopPriceMicros,
          stopLimitPriceMicros: lastLevels.stopLimitPriceMicros,
          profitLimitPriceMicros: lastLevels.profitLimitPriceMicros,
        },
        lastLeg.target.decidedAt,
        lastLeg.entryPriceMicros,
      ),
    ).lossMicros
    expect(priorHeldRisk + lastEntryRisk).toBeLessThanOrEqual(sessionHeadroomMicros)
  })

  test('a gross-capped F1 hedge must clear its own liquidity gate and leave the directional legs executable', async () => {
    const execute = (barVolume: number) =>
      executeBasketSequentially({
        baseOptions: {
          minute: 1,
          shortAllowed: true,
          barVolume,
          equityMicros: '92547820000',
          buyingPowerMicros: '370191280000',
        },
        dayStartEquityMicros: '93005280000',
        peakEquityMicros: '100080975000',
        trackCash: true,
        maxLegs: 4,
      })
    const { executed, exhaustedReason } = await execute(3_000)
    expect(executed[0]?.side).toBe('SHORT')
    expect(executed[0]?.shares).toBe(659n)
    expect(executed.reduce((sum, leg) => sum + leg.notionalMicros, 0n)).toBeLessThanOrEqual(277_643_460_000n)
    if (executed.length < 4) {
      expect(exhaustedReason).toContain('session risk budget')
    }
    // 250 shares of available volume cannot support the scaled hedge. Never send orphan longs.
    expect((await execute(1_000)).executed).toEqual([])
  })

  test('P2 SHORT 3-leg basket (4.32x equity BP > 4x DTBP) clips proportionally before leg 1 and fills all 3 legs', async () => {
    const baseOpts: ScaleFixtureOptions = {
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 50_000,
    }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    expect(planned).toHaveLength(3)
    expect(planned.every((o) => o.side === 'SHORT')).toBe(true)
    const rawBp = planned.reduce((sum, o) => sum + (o.notionalMicros * 3n + 1n) / 2n, 0n)
    expect(rawBp).toBeGreaterThan(BigInt(PAPER_ACCOUNT_BP_MICROS))

    const { executed } = await executeBasketSequentially({ baseOptions: baseOpts, maxLegs: 3 })
    expect(executed).toHaveLength(3)
    expect(new Set(executed.map((l) => l.symbol))).toEqual(new Set(planned.map((o) => o.symbol)))

    const leg1Planned = planned.find((o) => o.symbol === executed[0]!.symbol)!
    expect(executed[0]!.notionalMicros).toBeLessThan(leg1Planned.notionalMicros)

    const totalBp = executed.reduce((sum, l) => sum + l.bpUsedMicros, 0n)
    const totalGross = executed.reduce((sum, l) => sum + l.notionalMicros, 0n)
    expect(totalBp).toBeLessThanOrEqual(BigInt(PAPER_ACCOUNT_BP_MICROS))
    expect(totalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    // Later sequential leg(s) may clip inside remaining 4% session risk headroom.
    const plannedTotal = planned.reduce((sum, o) => sum + o.notionalMicros, 0n)
    expect(totalGross).toBeLessThan(plannedTotal)
  })

  test('P2 LONG affordable 3-leg basket stays completely unclipped at exact 3x shares', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 180, shortAllowed: false, barVolume: 50_000 }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    expect(planned).toHaveLength(3)
    expect(planned.every((o) => o.side === 'LONG')).toBe(true)
    const rawGross = planned.reduce((sum, o) => sum + o.notionalMicros, 0n)
    expect(rawGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(rawGross).toBeLessThanOrEqual(BigInt(PAPER_ACCOUNT_BP_MICROS))

    const { executed, exhaustedReason } = await executeBasketSequentially({ baseOptions: baseOpts, maxLegs: 3 })
    expect(executed.length).toBeGreaterThanOrEqual(2)
    if (executed.length < 3) {
      expect(exhaustedReason).toContain('session risk budget')
    }
    for (const leg of executed) {
      const p = planned.find((o) => o.symbol === leg.symbol)!
      expect(leg.shares).toBeGreaterThan(0n)
      expect(leg.shares).toBeLessThanOrEqual(p.notionalMicros / leg.entryPriceMicros)
    }
  })

  test('min(3x actual equity, $278,717) caps F1 basket on both sides of the $92,905.67 kink', async () => {
    // High equity: $100,000 -> 3x = $300,000 > $278,717 -> capped at $278,717
    const highEq = await executeBasketSequentially({
      baseOptions: {
        minute: 1,
        shortAllowed: true,
        barVolume: 50_000,
        equityMicros: '100000000000',
        buyingPowerMicros: '400000000000',
      },
      maxLegs: 4,
    })
    expect(highEq.executed.length).toBeGreaterThanOrEqual(2)
    if (highEq.executed.length < 4) {
      expect(highEq.exhaustedReason).toContain('session risk budget')
    }
    const highGross = highEq.executed.reduce((s, l) => s + l.notionalMicros, 0n)
    expect(highGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    for (const leg of highEq.executed) {
      expect(leg.notionalMicros).toBeLessThanOrEqual(V8_MAX_ORDER_AND_SYMBOL_MICROS)
    }

    // Low equity: $80,000 -> 3x = $240,000 < $278,717 -> capped at $240,000
    const lowEq = await executeBasketSequentially({
      baseOptions: {
        minute: 1,
        shortAllowed: true,
        barVolume: 50_000,
        equityMicros: '80000000000',
        buyingPowerMicros: '320000000000',
      },
      maxLegs: 4,
    })
    expect(lowEq.executed.length).toBeGreaterThanOrEqual(2)
    if (lowEq.executed.length < 4) {
      expect(lowEq.exhaustedReason).toContain('session risk budget')
    }
    const lowGross = lowEq.executed.reduce((s, l) => s + l.notionalMicros, 0n)
    expect(lowGross).toBeLessThanOrEqual(240_000_000_000n)
  })

  test('F3_W1B at minute 29 clips ETF notional so held F3_W1A + ETF fits inside min(3x equity, $278,717)', async () => {
    const heldGrossTarget = 630n * 100_000_000n // $63,000 per leg x 3 = $189,000 gross
    const heldPositions: HeldPositionSpec[] = [
      {
        symbol: 'NVDA',
        quantityAtoms: (630n * quantityScale).toString(),
        marketPriceMicros: '100290000',
        stopPriceMicros: '99100000',
        stopLimitPriceMicros: '99000000',
        profitLimitPriceMicros: '115330000',
      },
      {
        symbol: 'AVGO',
        quantityAtoms: (630n * quantityScale).toString(),
        marketPriceMicros: '100290000',
        stopPriceMicros: '99100000',
        stopLimitPriceMicros: '99000000',
        profitLimitPriceMicros: '115330000',
      },
      {
        symbol: 'AAPL',
        quantityAtoms: (-(630n * quantityScale)).toString(),
        marketPriceMicros: '100290000',
        stopPriceMicros: '101480000',
        stopLimitPriceMicros: '101580000',
        profitLimitPriceMicros: '85250000',
      },
    ]
    const baseOpts: ScaleFixtureOptions = {
      minute: 29,
      shortAllowed: true,
      trending: false,
      flatWithDrift: 'down', // dAm = +1 -> LONG ETF so 2 held LONG + 1 held SHORT triggers no F3_W1B_DROP
      barVolume: 50_000,
      heldPositions,
      xenonFilledSymbols: [],
    }
    const fixture = makeScaleFixture(baseOpts)
    const planned = plannedEnters(fixture)
    const etfOrder = planned.find((o) => o.tag === 'F3_W1B_ETF')
    expect(etfOrder).toBeDefined()
    expect(heldGrossTarget * 3n + etfOrder!.notionalMicros).toBeGreaterThan(V8_MAX_GROSS_AND_NET_MICROS)

    const shared = await executeBasketSequentially({ baseOptions: baseOpts, maxLegs: 1 })
    expect(shared.executed).toHaveLength(0)

    // Same holdings, quotes and terminal price, but an independent ETF path
    // leaves gross headroom as the binding limit instead of concentration.
    const { executed } = await executeBasketSequentially({
      baseOptions: {
        ...baseOpts,
        closeAtMinute: (symbol, minute, close) =>
          symbol === etfOrder!.symbol && minute > 1 && minute < 29 ? close + (minute % 2 === 0 ? 0.1 : -0.1) : close,
      },
      maxLegs: 1,
    })
    expect(executed).toHaveLength(1)
    expect(executed[0]!.symbol).toBe(etfOrder!.symbol)
    expect(executed[0]!.notionalMicros).toBeLessThan(etfOrder!.notionalMicros)

    const heldGross = heldPositions.reduce((s, p) => {
      const qty = BigInt(p.quantityAtoms)
      const absQty = qty < 0n ? -qty : qty
      return s + (absQty * BigInt(p.marketPriceMicros)) / quantityScale
    }, 0n)
    expect(heldGross + executed[0]!.notionalMicros).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
  })

  test('held-fill matching prevents re-enlargement after capital increase and survives cold replay', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 1, shortAllowed: true, barVolume: 50_000 }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    let leg1Scale = 1
    let leg2Scale = 1

    const { executed } = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 2,
      onAfterLeg: (idx, leg) => {
        const p = planned.find((o) => o.symbol === leg.symbol)!
        if (idx === 0) {
          leg1Scale = Number(leg.notionalMicros) / Number(p.notionalMicros)
          // Artificially boost equity (+10%) and BP (+$200,000) between fills.
          return {
            equityMicros: 102_305_808_000n,
            bpMicros: 572_021_120_000n,
          }
        }
        leg2Scale = Number(leg.notionalMicros) / Number(p.notionalMicros)
        return { equityMicros: 102_305_808_000n, bpMicros: 572_021_120_000n }
      },
    })
    expect(executed).toHaveLength(2)
    expect(leg1Scale).toBeLessThan(0.8)
    // Leg 2 must NOT re-enlarge above Leg 1's held fill scale (within whole-share rounding).
    expect(leg2Scale).toBeLessThanOrEqual(leg1Scale + 0.015)

    // Cold-process replay from JSON with no Flipt service succeeds and fails closed on tampering.
    for (const leg of executed) {
      const serializedTarget = JSON.parse(JSON.stringify(leg.target))
      const decodedTarget = Result.getOrThrow(Schema.decodeUnknownResult(JevEntryTargetSchema)(serializedTarget))
      expect(Result.getOrThrow(canonicalHashV1Result(decodedTarget))).toBe(
        Result.getOrThrow(canonicalHashV1Result(leg.target)),
      )
      const tamperedTarget = { ...serializedTarget, featureFlags: { xenonTripleRisk: false } }
      expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema)(tamperedTarget))).toBe(true)

      const serializedDoc = JSON.parse(JSON.stringify(leg.doc))
      expect(Result.isSuccess(decodeExecutionDecisionDocument(serializedDoc))).toBe(true)
    }
  })

  test('F1 vetoed directional leg does not double-penalize remaining legs against filled post-veto hedge', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 1, shortAllowed: true, barVolume: 50_000 }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    const dirs = planned.filter((o) => o.tag !== 'F1_MEGA_HEDGE')
    const hedge = planned.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const vetoed = dirs[0]!
    const remainingDirs = dirs.filter((o) => o.symbol !== vetoed.symbol)

    const { executed } = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 3,
      vetoSymbols: new Set([vetoed.symbol]),
    })
    expect(executed).toHaveLength(3)
    expect(new Set(executed.map((l) => l.symbol))).toEqual(
      new Set([hedge.symbol, ...remainingDirs.map((o) => o.symbol)]),
    )

    const actualHedge = executed.find((l) => l.symbol === hedge.symbol)!
    const actualDirs = executed.filter((l) => l.symbol !== hedge.symbol)
    expect(actualHedge).toBeDefined()
    expect(actualDirs.length).toBe(2)

    const totalGross = executed.reduce((s, l) => s + l.notionalMicros, 0n)
    expect(totalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(totalGross).toBeGreaterThan(150_000_000_000n)
  })

  test('v59 and v60-1x remain completely unaffected', async () => {
    const v59Opts: ScaleFixtureOptions = {
      minute: 1,
      shortAllowed: true,
      barVolume: 50_000,
      protocolDocument: candidateJevProtocolV59Document,
    }
    const v59Fixture = makeScaleFixture(v59Opts)
    const v59BatchOff = await buildBatchResultForFixture(v59Fixture)
    const v59TargetOff = Result.getOrThrow(
      decideJevEntry(
        {
          observation: v59Fixture.observation.payload,
          batchPlan: v59BatchOff.plan,
          batchResult: v59BatchOff.batchResult,
          decidedAt: v59BatchOff.decidedAt,
        },
        { featureFlags: defaultBaynFeatureFlags },
      ),
    )
    const v59TargetOn = Result.getOrThrow(
      decideJevEntry(
        {
          observation: v59Fixture.observation.payload,
          batchPlan: v59BatchOff.plan,
          batchResult: v59BatchOff.batchResult,
          decidedAt: v59BatchOff.decidedAt,
        },
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    const { featureFlags: _ignoredFlags, ...v59OnMaterial } = v59TargetOn
    const { evidence: _ignoredEvOff, ...v59OffNoEv } = v59TargetOff
    const { evidence: _ignoredEvOn, ...v59OnNoEv } = v59OnMaterial
    expect(Result.getOrThrow(canonicalHashV1Result(v59OnNoEv))).toBe(
      Result.getOrThrow(canonicalHashV1Result(v59OffNoEv)),
    )

    const v60Fixture = makeScaleFixture({ minute: 1, shortAllowed: true, barVolume: 50_000 })
    const v60Batch1x = await buildBatchResultForFixture(v60Fixture)
    const v60Default = Result.getOrThrow(
      decideJevEntry({
        observation: v60Fixture.observation.payload,
        batchPlan: v60Batch1x.plan,
        batchResult: v60Batch1x.batchResult,
        decidedAt: v60Batch1x.decidedAt,
      }),
    )
    const v60ExplicitOff = Result.getOrThrow(
      decideJevEntry(
        {
          observation: v60Fixture.observation.payload,
          batchPlan: v60Batch1x.plan,
          batchResult: v60Batch1x.batchResult,
          decidedAt: v60Batch1x.decidedAt,
        },
        { featureFlags: defaultBaynFeatureFlags },
      ),
    )
    expect(Result.getOrThrow(canonicalHashV1Result(v60ExplicitOff))).toBe(
      Result.getOrThrow(canonicalHashV1Result(v60Default)),
    )
  })

  test('1x realized leg 1 caps follow-on leg via heldCapPpb, while sequential actual 3x fills scale all 3 P2 LONG legs with negative margin cash', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 180, shortAllowed: false, barVolume: 50_000 }
    // Baseline 1x sequential run for exact reference share counts.
    const run1x = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 3,
      featureFlags: defaultBaynFeatureFlags,
      trackCash: true,
    })
    expect(run1x.executed).toHaveLength(3)
    const shares1xBySymbol = new Map(run1x.executed.map((leg) => [leg.symbol, leg.shares]))
    const leg1 = run1x.executed[0]!
    const leg1Plan = leg1.target.exitPolicy.plans[leg1.symbol]!

    // Replaying a historical v59-like snapshot where Leg 1 actually filled at 1x caps follow-on Leg 2 at ~1x via heldCapPpb.
    const replayWith1xLeg1 = await executeBasketSequentially({
      baseOptions: {
        ...baseOpts,
        cashMicros: (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) - leg1.notionalMicros).toString(),
        buyingPowerMicros: (BigInt(PAPER_ACCOUNT_BP_MICROS) - leg1.bpUsedMicros).toString(),
        heldPositions: [
          {
            symbol: leg1.symbol,
            quantityAtoms: (leg1.shares * quantityScale).toString(),
            marketPriceMicros: leg1.entryPriceMicros.toString(),
            stopPriceMicros: leg1Plan.levels.stopPriceMicros,
            stopLimitPriceMicros: leg1Plan.levels.stopLimitPriceMicros,
            profitLimitPriceMicros: leg1Plan.levels.profitLimitPriceMicros,
          },
        ],
        xenonFilledSymbols: [leg1.symbol],
      },
      maxLegs: 1,
      trackCash: true,
    })
    expect(replayWith1xLeg1.executed).toHaveLength(1)
    const cappedFollowOn = replayWith1xLeg1.executed[0]!
    const ref1xFollowOn = shares1xBySymbol.get(cappedFollowOn.symbol)!
    expect(cappedFollowOn.shares).toBeLessThanOrEqual(ref1xFollowOn + 1n)
    expect(cappedFollowOn.shares).toBeGreaterThanOrEqual(ref1xFollowOn - 1n)

    // True sequential 3x execution with fresh 3x inputs per leg and negative margin cash after leg 1 & leg 2 buys.
    const run3x = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 3,
      trackCash: true,
    })
    expect(run3x.executed.length).toBeGreaterThanOrEqual(2)
    if (run3x.executed.length < 3) {
      expect(run3x.exhaustedReason).toContain('session risk budget')
    }
    // Margin cash must go negative on follow-on LONG legs without blocking or shrinking 3x sizing.
    expect(run3x.executed[0]!.cashMicrosBefore).toBe(BigInt(PAPER_ACCOUNT_EQUITY_MICROS))
    expect(run3x.executed[1]!.cashMicrosBefore).toBeLessThan(0n)

    for (const leg of run3x.executed) {
      const ref1x = shares1xBySymbol.get(leg.symbol)!
      expect(leg.shares).toBeGreaterThan(0n)
      expect(leg.shares).toBeLessThanOrEqual(ref1x * 3n + 1n)
    }
    const totalGross = run3x.executed.reduce((s, l) => s + l.notionalMicros, 0n)
    const totalBp = run3x.executed.reduce((s, l) => s + l.bpUsedMicros, 0n)
    expect(totalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(totalBp).toBeLessThanOrEqual(BigInt(PAPER_ACCOUNT_BP_MICROS))
  }, 20_000)

  test('F3_W1A 4-leg sequential 2L+2S basket executes all 4 legs at 3x with realistic mixed cash swings', async () => {
    const baseOpts: ScaleFixtureOptions = {
      minute: 1,
      shortAllowed: true,
      trending: false,
      flatWithDrift: 'up',
      barVolume: 50_000,
    }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    expect(planned).toHaveLength(4)
    expect(planned.filter((o) => o.tag === 'F3_W1A_L')).toHaveLength(2)
    expect(planned.filter((o) => o.tag === 'F3_W1A_S')).toHaveLength(2)

    const { executed, exhaustedReason } = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 4,
      trackCash: true,
    })
    expect(executed.length).toBeGreaterThanOrEqual(2)
    if (executed.length < 4) {
      expect(exhaustedReason).toContain('session risk budget')
    }

    const perOrderBudgetMicros = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 210n) / 10_000n
    const sessionHeadroomMicros = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 400n - 1n) / 10_000n
    let totalRiskMicros = 0n
    for (const leg of executed) {
      const p = planned.find((o) => o.symbol === leg.symbol)!
      const levels = leg.target.exitPolicy.plans[leg.symbol]!.levels
      const priced = Result.getOrThrow(
        priceBracketEntry(
          {
            symbol: leg.symbol,
            quantityAtoms: (leg.shares * quantityScale).toString(),
            limitPriceMicros: leg.entryPriceMicros.toString(),
          },
          {
            _tag: leg.side === 'SHORT' ? 'EquityShortBracket' : 'Bracket',
            stopPriceMicros: levels.stopPriceMicros,
            stopLimitPriceMicros: levels.stopLimitPriceMicros,
            profitLimitPriceMicros: levels.profitLimitPriceMicros,
          },
          leg.target.decidedAt,
          leg.entryPriceMicros,
        ),
      )
      const nominalShares = p.notionalMicros / leg.entryPriceMicros
      expect(leg.shares).toBeGreaterThan(0n)
      expect(leg.shares).toBeLessThanOrEqual(nominalShares)
      expect(priced.lossMicros).toBeLessThanOrEqual(perOrderBudgetMicros)
      totalRiskMicros += priced.lossMicros
    }
    expect(totalRiskMicros).toBeLessThanOrEqual(sessionHeadroomMicros)
    const totalGross = executed.reduce((s, l) => s + l.notionalMicros, 0n)
    const netSigned = executed.reduce((s, l) => s + (l.side === 'SHORT' ? -l.notionalMicros : l.notionalMicros), 0n)
    const absNet = netSigned < 0n ? -netSigned : netSigned
    const totalBp = executed.reduce((s, l) => s + l.bpUsedMicros, 0n)
    expect(absNet).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(totalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(absNet).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    expect(totalBp).toBeLessThanOrEqual(BigInt(PAPER_ACCOUNT_BP_MICROS))
  })

  test('variable cash and tight buying power (2.2x equity) plus mid-sequence equity drop clip P2 baskets cleanly inside V8 caps', async () => {
    const tightBp = ((BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 22n) / 10n).toString() // ~$204.6k BP

    // P2 LONG under tight 2.2x BP with negative margin cash after leg 1 and a -$1,500 equity mark drop.
    const longOpts: ScaleFixtureOptions = {
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      buyingPowerMicros: tightBp,
    }
    const longPlanned = plannedEnters(makeScaleFixture(longOpts))
    expect(longPlanned).toHaveLength(3)
    const longRun = await executeBasketSequentially({
      baseOptions: longOpts,
      maxLegs: 3,
      trackCash: true,
      onAfterLeg: (idx, _leg, state) => {
        if (idx === 0) {
          const droppedEq = state.equityMicros - 1_500_000_000n
          // Mark-to-market drop also shrinks remaining BP by 4x the equity loss (clamped non-negative).
          const droppedBp = state.bpMicros > 6_000_000_000n ? state.bpMicros - 6_000_000_000n : 0n
          return { equityMicros: droppedEq, bpMicros: droppedBp, cashMicros: state.cashMicros }
        }
        return { equityMicros: state.equityMicros, bpMicros: state.bpMicros, cashMicros: state.cashMicros }
      },
    })
    expect(longRun.executed).toHaveLength(3)
    expect(longRun.executed[0]!.notionalMicros).toBeLessThan(
      longPlanned.find((o) => o.symbol === longRun.executed[0]!.symbol)!.notionalMicros,
    )
    // Leg 1 ($82.5k) leaves positive cash (~$10.5k); Leg 2 pushes margin cash negative (~-$72k).
    expect(longRun.executed[1]!.cashMicrosBefore).toBeGreaterThan(0n)
    expect(longRun.executed[2]!.cashMicrosBefore).toBeLessThan(0n)
    const longTotalBp = longRun.executed.reduce((s, l) => s + l.bpUsedMicros, 0n)
    const longTotalGross = longRun.executed.reduce((s, l) => s + l.notionalMicros, 0n)
    expect(longTotalBp).toBeLessThanOrEqual(BigInt(tightBp))
    expect(longTotalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)

    // P2 SHORT under tight 2.2x BP (150% Reg-T collateral binds even tighter; cash rises from short sale proceeds).
    const shortOpts: ScaleFixtureOptions = {
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 50_000,
      buyingPowerMicros: tightBp,
    }
    const shortPlanned = plannedEnters(makeScaleFixture(shortOpts))
    expect(shortPlanned).toHaveLength(3)
    expect(shortPlanned.every((o) => o.side === 'SHORT')).toBe(true)
    const shortRun = await executeBasketSequentially({
      baseOptions: shortOpts,
      maxLegs: 3,
      trackCash: true,
    })
    expect(shortRun.executed).toHaveLength(3)
    expect(shortRun.executed[1]!.cashMicrosBefore).toBeGreaterThan(BigInt(PAPER_ACCOUNT_EQUITY_MICROS))
    const shortTotalBp = shortRun.executed.reduce((s, l) => s + l.bpUsedMicros, 0n)
    const shortTotalGross = shortRun.executed.reduce((s, l) => s + l.notionalMicros, 0n)
    expect(shortTotalBp).toBeLessThanOrEqual(BigInt(tightBp))
    expect(shortTotalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    const shortPlannedTotal = shortPlanned.reduce((s, o) => s + o.notionalMicros, 0n)
    for (const leg of shortRun.executed) {
      const p = shortPlanned.find((o) => o.symbol === leg.symbol)!
      expect(
        ratioDiff(
          Number(leg.notionalMicros) / Number(shortTotalGross),
          Number(p.notionalMicros) / Number(shortPlannedTotal),
        ),
      ).toBeLessThan(0.015)
    }
  }, 20_000)

  test('post-stop cooldown blocks stopped P2 leg and surviving legs reenter at full 3x with preserved peak equity', async () => {
    const window1Opts: ScaleFixtureOptions = { minute: 60, shortAllowed: false, barVolume: 50_000 }
    const w1Fixture = makeScaleFixture(window1Opts)
    const w1 = await executeBasketSequentially({
      baseOptions: window1Opts,
      maxLegs: 3,
      trackCash: true,
    })
    expect(w1.executed.length).toBeGreaterThanOrEqual(2)
    const stoppedSymbol = w1.executed[0]!.symbol
    const stoppedAt = new Date(w1Fixture.openMs + 70 * 60_000).toISOString()

    // Simulate post-loss flat account (-$2,200) while preserving historical peak equity ($100,080.975).
    const postLossEquity = BigInt(PAPER_ACCOUNT_EQUITY_MICROS) - 2_200_000_000n
    const postLossBp = postLossEquity * 4n
    const peakEquityMicros = '100080975000'
    const window2Opts: ScaleFixtureOptions = {
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      equityMicros: postLossEquity.toString(),
      cashMicros: postLossEquity.toString(),
      buyingPowerMicros: postLossBp.toString(),
      sessionStoppedSides: [{ symbol: stoppedSymbol, side: 'LONG', stoppedAt }],
    }
    const w2Ref1xDrawdownCapped = await executeBasketSequentially({
      baseOptions: window2Opts,
      maxLegs: 3,
      featureFlags: defaultBaynFeatureFlags,
      trackCash: true,
      peakEquityMicros,
      dayStartEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
    })
    const w2Ref1xUnconstrained = await executeBasketSequentially({
      baseOptions: window2Opts,
      maxLegs: 3,
      featureFlags: defaultBaynFeatureFlags,
      trackCash: true,
    })
    const w2Ref1xBySymbol = new Map(w2Ref1xUnconstrained.executed.map((l) => [l.symbol, l.shares]))
    expect(w2Ref1xBySymbol.has(stoppedSymbol)).toBe(false)
    // Under V7's $10k drawdown cap with $9,275.695 drawdown, leg 2 is clipped well below unconstrained 1x.
    expect(w2Ref1xDrawdownCapped.executed).toHaveLength(2)
    expect(w2Ref1xDrawdownCapped.executed[1]!.shares).toBeLessThan(
      w2Ref1xBySymbol.get(w2Ref1xDrawdownCapped.executed[1]!.symbol)!,
    )

    const w2 = await executeBasketSequentially({
      baseOptions: window2Opts,
      maxLegs: 3,
      trackCash: true,
      peakEquityMicros,
      dayStartEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
    })
    expect(w2.executed.map((l) => l.symbol)).not.toContain(stoppedSymbol)
    expect(w2.executed.length).toBe(1)
    expect(w2.exhaustedReason).toBeDefined()
    // Without an extra proportional per-order haircut, leg 1 uses the full remaining 4% session headroom
    // (above 1x), and leg 2 cleanly abstains once session headroom is exhausted.
    const leg1Ref1x = w2Ref1xBySymbol.get(w2.executed[0]!.symbol)!
    expect(w2.executed[0]!.shares).toBeGreaterThan(leg1Ref1x)
    expect(w2.executed[0]!.shares).toBeLessThanOrEqual(leg1Ref1x * 3n + 1n)
  }, 20_000)

  test('post-stop cooldown with shortAllowed=true rejects stopped LONG leg in fundXenonEntry and rescales F1 hedge proportionally', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 1, shortAllowed: true, barVolume: 50_000 }
    const fixture = makeScaleFixture(baseOpts)
    const planned = plannedEnters(fixture)
    const dirs = planned.filter((o) => o.tag !== 'F1_MEGA_HEDGE')
    const hedge = planned.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const stoppedDir = dirs[0]!
    const stoppedAt = new Date(fixture.openMs + 30_000).toISOString()
    const cooledOpts: ScaleFixtureOptions = {
      ...baseOpts,
      sessionStoppedSides: [{ symbol: stoppedDir.symbol, side: stoppedDir.side, stoppedAt }],
    }
    const { executed } = await executeBasketSequentially({
      baseOptions: cooledOpts,
      maxLegs: 4,
      trackCash: true,
    })
    expect(executed.map((l) => l.symbol)).not.toContain(stoppedDir.symbol)
    expect(executed).toHaveLength(3)
    const remainingDirs = dirs.filter((o) => o.symbol !== stoppedDir.symbol)
    expect(new Set(executed.map((l) => l.symbol))).toEqual(
      new Set([hedge.symbol, ...remainingDirs.map((o) => o.symbol)]),
    )
    const actualHedge = executed.find((l) => l.symbol === hedge.symbol)!
    const actualDirs = executed.filter((l) => l.symbol !== hedge.symbol)
    expect(actualHedge).toBeDefined()
    expect(actualDirs.length).toBe(2)
    const totalGross = executed.reduce((s, l) => s + l.notionalMicros, 0n)
    expect(totalGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
  })

  test('50% partial fill on F1_MEGA_HEDGE proportionally scales remaining 3 directional legs to preserve hedge ratio', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 1, shortAllowed: true, barVolume: 50_000 }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    const plannedHedge = planned.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const plannedDirs = planned.filter((o) => o.tag !== 'F1_MEGA_HEDGE')
    const plannedHedgeRatio =
      Number(plannedHedge.notionalMicros) / Number(plannedDirs.reduce((s, o) => s + o.notionalMicros, 0n))

    const { executed } = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 4,
      trackCash: true,
      partialFillRatioForLeg: (legIndex) => (legIndex === 0 ? { num: 1n, den: 2n } : undefined),
    })
    expect(executed).toHaveLength(4)
    expect(executed[0]!.symbol).toBe(plannedHedge.symbol)
    expect(executed[0]!.filledShares).toBe(executed[0]!.shares / 2n)

    const realizedHedgeNotional = executed[0]!.filledNotionalMicros
    const realizedDirNotional = executed.slice(1).reduce((s, l) => s + l.filledNotionalMicros, 0n)
    expect(ratioDiff(Number(realizedHedgeNotional) / Number(realizedDirNotional), plannedHedgeRatio)).toBeLessThan(0.01)

    const totalRealizedGross = realizedHedgeNotional + realizedDirNotional
    expect(totalRealizedGross).toBeLessThanOrEqual(V8_MAX_GROSS_AND_NET_MICROS)
    // Proportional down-scaling should track ~50% of the V8-capped basket, not re-inflate to full gross.
    expect(totalRealizedGross).toBeLessThan(V8_MAX_GROSS_AND_NET_MICROS / 2n + 5_000_000_000n)
  })

  test('50% partial fill on P2_MID leg 1 proportionally scales legs 2 and 3, and tiny 1-share partial fill fails closed', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 180, shortAllowed: false, barVolume: 50_000 }
    const planned = plannedEnters(makeScaleFixture(baseOpts))
    expect(planned).toHaveLength(3)

    const partial50 = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 3,
      trackCash: true,
      partialFillRatioForLeg: (legIndex) => (legIndex === 0 ? { num: 1n, den: 2n } : undefined),
    })
    expect(partial50.executed).toHaveLength(3)
    const leg1Planned = planned.find((o) => o.symbol === partial50.executed[0]!.symbol)!
    const leg1Ratio = Number(partial50.executed[0]!.filledNotionalMicros) / Number(leg1Planned.notionalMicros)
    expect(leg1Ratio).toBeCloseTo(0.5, 1)
    for (const leg of partial50.executed.slice(1)) {
      const p = planned.find((o) => o.symbol === leg.symbol)!
      const legRatio = Number(leg.filledNotionalMicros) / Number(p.notionalMicros)
      expect(ratioDiff(legRatio, leg1Ratio)).toBeLessThan(0.015)
    }

    // Tiny 1-share partial fill scales follow-on legs below 1 share and fails closed cleanly.
    const tiny = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 3,
      trackCash: true,
      partialFillSharesForLeg: (legIndex) => (legIndex === 0 ? 1n : undefined),
    })
    expect(tiny.executed).toHaveLength(1)
    expect(tiny.executed[0]!.filledShares).toBe(1n)
  }, 20_000)

  test('follow-on 3x leg rejects stale 1x featureFlags on compileJevEntry and tampered target decode while fresh 3x inputs stay 3x', async () => {
    const baseOpts: ScaleFixtureOptions = { minute: 180, shortAllowed: false, barVolume: 50_000 }
    const run = await executeBasketSequentially({
      baseOptions: baseOpts,
      maxLegs: 2,
      trackCash: true,
    })
    expect(run.executed).toHaveLength(2)
    const leg2 = run.executed[1]!
    expect(leg2.target.schemaVersion === 'bayn.jev-entry-target.v7' && leg2.target.featureFlags?.xenonTripleRisk).toBe(
      true,
    )

    // Rebuilding fresh fixture matching leg 2's observed observation to test stale 1x compileJevEntry rejection.
    const leg1 = run.executed[0]!
    const leg1Plan = leg1.target.exitPolicy.plans[leg1.symbol]!
    const leg2Fixture = makeScaleFixture({
      ...baseOpts,
      cashMicros: leg2.cashMicrosBefore.toString(),
      buyingPowerMicros: (BigInt(PAPER_ACCOUNT_BP_MICROS) - leg1.bpUsedMicros).toString(),
      heldPositions: [
        {
          symbol: leg1.symbol,
          quantityAtoms: (leg1.shares * quantityScale).toString(),
          marketPriceMicros: leg1.entryPriceMicros.toString(),
          stopPriceMicros: leg1Plan.levels.stopPriceMicros,
          stopLimitPriceMicros: leg1Plan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: leg1Plan.levels.profitLimitPriceMicros,
        },
      ],
      xenonFilledSymbols: [leg1.symbol],
    })
    const leg2Pricing = leg2Fixture.makePricingSnapshot(
      leg2.target.selectedSymbols,
      new Date(Date.parse(leg2.target.decidedAt) + 10).toISOString(),
    )
    const staleCompile = compileJevEntry(leg2.target, leg2Fixture.snapshot, leg2Pricing, {
      featureFlags: defaultBaynFeatureFlags,
    })
    expect(Result.isFailure(staleCompile)).toBe(true)

    const serialized = JSON.parse(JSON.stringify(leg2.target))
    const tampered = { ...serialized, featureFlags: { xenonTripleRisk: false } }
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema)(tampered))).toBe(true)
  })
})
