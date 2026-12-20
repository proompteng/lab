import { Clock, Data, Effect, Result } from 'effect'

import { COMPOUNDING_SCALE, type CompoundingPolicy } from '@/src/compounding/kernel'
import {
  computeDrawdownGuardedMetaPlan,
  type MetaAllocationPlan,
  type MetaSleeveInput,
} from '@/src/compounding/meta-allocator'
import { canonicalHashV1Result } from '@/src/hash'
import {
  asset,
  growthPolicy,
  parameters as growthParameters,
  universe as macroSwingUniverse,
} from '@/src/strategy/macro-swing-growth/policy'
import { computeMacroSwingGrowthSignal } from '@/src/strategy/macro-swing-growth/signals'
import { utcInstantFromEpochMillis } from '@/src/time'
import { BarAdjustment, makeRunnerAlpaca } from '@/tools/macro-canary-runner/alpaca'
import { Mode } from '@/tools/macro-canary-runner/contract'
import { nyTime, readBars, readWindow } from '@/tools/macro-canary-runner/market'

export class MacroSwingGrowthShadowError extends Data.TaggedError('MacroSwingGrowthShadowError')<{
  readonly stage: string
  readonly message: string
  readonly cause?: unknown
}> {}

const digest = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

const historyStartSession = '2022-01-27'
const minimumSessions = growthParameters.stockCloses + 1
const shadowCostRoundTripBps = 5
const annualizationFactor = 252

export const macroSwingGrowthShadowPolicy = Object.freeze({
  version: 'bayn.macro-swing-growth-shadow.v1' as const,
  policySchema: growthPolicy.schema,
  profile: growthPolicy.profile,
  universe: macroSwingUniverse,
  targetVolatility: growthParameters.targetVolatility,
  growthCap: growthParameters.growthCap,
  grossCap: growthParameters.grossCap,
  costRoundTripBps: shadowCostRoundTripBps,
  historySessions: 252,
  hash: digest({
    version: 'bayn.macro-swing-growth-shadow.v1',
    policy: growthPolicy,
    costRoundTripBps: shadowCostRoundTripBps,
  }),
})

export interface MacroSwingGrowthPositionWeight {
  readonly symbol: (typeof macroSwingUniverse)[number]
  readonly weight: number
  readonly isGrowthStock: boolean
}

export interface MacroSwingGrowthShadowReceipt {
  readonly schemaVersion: 'bayn.macro-swing-growth-shadow-receipt.v1'
  readonly mode: 'shadow'
  readonly policyHash: string
  readonly snapshotSha256: string
  readonly signalSession: string
  readonly signalCloseAt: string
  readonly executionSession: string
  readonly executionOpenAt: string
  readonly timestamp: string
  readonly grossWeight: number
  readonly etfWeight: number
  readonly growthStockWeight: number
  readonly cashWeight: number
  readonly activePositions: readonly MacroSwingGrowthPositionWeight[]
  readonly weights: readonly number[]
  readonly signalOpens: readonly number[]
  readonly signalCloses: readonly number[]
  readonly priorSignalCloses: readonly number[]
  readonly receiptSha256: string
}

export interface MacroSwingGrowthObservation {
  readonly sessionDate: string
  readonly executionSession: string
  readonly grossWeight: number
  readonly growthStockWeight: number
  readonly dailyTurnover: number
  readonly dailyGrossReturn: number
  readonly dailyNetReturn: number
  readonly spyDailyReturn: number
  readonly excessReturnVsSpy: number
  readonly nav: number
  readonly spyNav: number
  readonly drawdown: number
  readonly receiptSha256: string
}

export interface MacroSwingGrowthShadowTrack {
  readonly policyHash: string
  readonly startedAt: string
  readonly lastFrozenAt: string
  readonly lastRevision: string
  readonly lastSignalSession: string
  readonly expectedExecutionSession: string
  readonly lastWeights: readonly number[]
  readonly lastCloses: readonly number[]
  readonly cash: number
  readonly shares: readonly number[]
  readonly nav: number
  readonly peakNav: number
  readonly spyNav: number
  readonly maxDrawdown: number
  readonly totalSessions: number
  readonly observations: readonly MacroSwingGrowthObservation[]
  readonly historyHash: string
}

export interface MacroSwingGrowthShadowReport {
  readonly mode: 'shadow'
  readonly policyHash: string
  readonly session: string
  readonly executionSession: string
  readonly observations: number
  readonly nav: number
  readonly cumulativeReturn: number
  readonly spyCumulativeReturn: number
  readonly cumulativeExcessReturnVsSpy: number
  readonly maxDrawdown: number
  readonly annualizedSharpe: number | null
  readonly annualizedCagr: number | null
  readonly latestDailyNetReturn: number
  readonly latestGrossWeight: number
  readonly latestGrowthStockWeight: number
  readonly activePositionCount: number
  readonly historyHash: string
}

export const runMacroSwingGrowthShadow = Effect.fn('macro-swing-growth.shadow')(function* () {
  const { alpaca } = yield* makeRunnerAlpaca('CORE', Mode.Shadow, true)
  const nowMs = yield* Clock.currentTimeMillis
  const window = yield* readWindow(alpaca, nowMs, historyStartSession, minimumSessions).pipe(
    Effect.mapError((cause) => new MacroSwingGrowthShadowError({ stage: 'calendar', message: cause.message, cause })),
  )
  const calendar = window.sessions.map((session) => ({
    date: session.date,
    openAt: nyTime(session.date, session.open),
    closeAt: nyTime(session.date, session.close),
  }))
  const dates = window.sessions.slice(0, -1).map(({ date }) => date)
  const adjusted = yield* readBars(alpaca, macroSwingUniverse, dates, window.barEnd, BarAdjustment.All).pipe(
    Effect.mapError((cause) => new MacroSwingGrowthShadowError({ stage: 'market', message: cause.message, cause })),
  )

  const bars = yield* Effect.try({
    try: () =>
      dates.map((date, idx) => {
        const closeAt = calendar[idx]!.closeAt
        const midnight = nyTime(date, '00:00')
        return macroSwingUniverse.map((symbol) => {
          const bar = adjusted.get(symbol)?.get(midnight)
          if (bar === undefined) {
            throw new MacroSwingGrowthShadowError({
              stage: 'market',
              message: `Missing adjusted daily bar for ${symbol} on ${date}`,
            })
          }
          return {
            symbol,
            date,
            open: bar.o,
            close: bar.c,
            availableAt: closeAt,
          }
        })
      }),
    catch: (cause) =>
      cause instanceof MacroSwingGrowthShadowError
        ? cause
        : new MacroSwingGrowthShadowError({ stage: 'market', message: String(cause), cause }),
  })

  const snapshot = {
    schema: 'bayn.macro-swing-growth-close-snapshot.v1' as const,
    datasetVersion: `alpaca-sip-1day-${window.lastDate}`,
    adjustment: 'all' as const,
    calendar,
    bars: bars.map((row) =>
      row.map(({ symbol, date, close, availableAt }) => ({
        symbol,
        date,
        close,
        availableAt,
      })),
    ),
  }
  const snapshotSha256 = yield* Effect.fromResult(canonicalHashV1Result(snapshot)).pipe(
    Effect.mapError(
      (cause) => new MacroSwingGrowthShadowError({ stage: 'hash', message: 'Cannot hash close snapshot', cause }),
    ),
  )

  const signal = yield* Effect.fromResult(
    computeMacroSwingGrowthSignal(growthPolicy, {
      asOf: nowMs,
      snapshotHash: snapshotSha256,
      snapshot,
    }),
  ).pipe(
    Effect.mapError((cause) => new MacroSwingGrowthShadowError({ stage: 'signal', message: cause.message, cause })),
  )

  let etfWeight = 0
  let growthStockWeight = 0
  const activePositions: MacroSwingGrowthPositionWeight[] = []
  for (const [i, symbol] of macroSwingUniverse.entries()) {
    const weight = signal.weights[i] ?? 0
    const isGrowthStock = i >= asset.NVDA
    if (isGrowthStock) growthStockWeight += weight
    else etfWeight += weight
    if (weight > 1e-9) {
      activePositions.push({ symbol, weight, isGrowthStock })
    }
  }
  activePositions.sort((a, b) => b.weight - a.weight || a.symbol.localeCompare(b.symbol))
  const grossWeight = etfWeight + growthStockWeight
  const cashWeight = Math.max(0, 1 - grossWeight)
  const latestBars = bars[bars.length - 1]!
  const priorBars = bars[bars.length - 2]!
  const signalOpens = latestBars.map((row) => row.open)
  const signalCloses = latestBars.map((row) => row.close)
  const priorSignalCloses = priorBars.map((row) => row.close)

  const material = {
    schemaVersion: 'bayn.macro-swing-growth-shadow-receipt.v1' as const,
    mode: 'shadow' as const,
    policyHash: signal.policyHash,
    snapshotSha256,
    signalSession: signal.signalDate,
    signalCloseAt: utcInstantFromEpochMillis(signal.signalCloseAt),
    executionSession: signal.executionDate,
    executionOpenAt: utcInstantFromEpochMillis(signal.executionOpenAt),
    grossWeight,
    etfWeight,
    growthStockWeight,
    cashWeight,
    activePositions,
    weights: signal.weights,
    signalOpens,
    signalCloses,
    priorSignalCloses,
  }
  const receiptSha256 = yield* Effect.fromResult(canonicalHashV1Result(material)).pipe(
    Effect.mapError(
      (cause) => new MacroSwingGrowthShadowError({ stage: 'hash', message: 'Cannot hash shadow receipt', cause }),
    ),
  )
  return {
    ...material,
    timestamp: utcInstantFromEpochMillis(nowMs),
    receiptSha256,
  } satisfies MacroSwingGrowthShadowReceipt
})

const computeAnnualizedSharpe = (returns: readonly number[]): number | null => {
  if (returns.length < 5) return null
  const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length
  const variance = returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (returns.length - 1)
  if (!(variance > 0) || !Number.isFinite(variance)) return null
  return (mean / Math.sqrt(variance)) * Math.sqrt(annualizationFactor)
}

const computeAnnualizedCagr = (nav: number, sessions: number): number | null => {
  if (sessions < 20 || !(nav > 0)) return null
  return nav ** (annualizationFactor / sessions) - 1
}

export const learnMacroSwingGrowthShadow = (
  prior: MacroSwingGrowthShadowTrack | null,
  receipt: MacroSwingGrowthShadowReceipt,
  frozenAt: string,
  revision: string,
): { readonly track: MacroSwingGrowthShadowTrack; readonly report: MacroSwingGrowthShadowReport } | null => {
  if (
    receipt.weights.length !== macroSwingUniverse.length ||
    receipt.signalOpens.length !== macroSwingUniverse.length ||
    receipt.signalCloses.length !== macroSwingUniverse.length ||
    receipt.priorSignalCloses.length !== macroSwingUniverse.length ||
    receipt.signalOpens.some((open) => !Number.isFinite(open) || open <= 0) ||
    receipt.signalCloses.some((close) => !Number.isFinite(close) || close <= 0) ||
    receipt.priorSignalCloses.some((close) => !Number.isFinite(close) || close <= 0)
  ) {
    return null
  }

  // Idempotent if already recorded for this exact signalSession.
  if (prior !== null && prior.lastSignalSession >= receipt.signalSession) {
    if (prior.lastSignalSession === receipt.signalSession) {
      const latest = prior.observations[prior.observations.length - 1]
      const returns = prior.observations.map((obs) => obs.dailyNetReturn)
      return {
        track: prior,
        report: {
          mode: 'shadow',
          policyHash: prior.policyHash,
          session: prior.lastSignalSession,
          executionSession: latest?.executionSession ?? receipt.executionSession,
          observations: prior.totalSessions,
          nav: prior.nav,
          cumulativeReturn: prior.nav - 1,
          spyCumulativeReturn: prior.spyNav - 1,
          cumulativeExcessReturnVsSpy: prior.nav - prior.spyNav,
          maxDrawdown: prior.maxDrawdown,
          annualizedSharpe: computeAnnualizedSharpe(returns),
          annualizedCagr: computeAnnualizedCagr(prior.nav, prior.totalSessions),
          latestDailyNetReturn: latest?.dailyNetReturn ?? 0,
          latestGrossWeight: receipt.grossWeight,
          latestGrowthStockWeight: receipt.growthStockWeight,
          activePositionCount: receipt.activePositions.length,
          historyHash: prior.historyHash,
        },
      }
    }
    return null
  }

  const continuing =
    prior !== null && prior.policyHash === receipt.policyHash && prior.shares.length === macroSwingUniverse.length

  // Session 1 (or policy reset): start flat in cash; store receipt.weights to execute at the next session's open.
  if (!continuing) {
    const initialShares = Array<number>(macroSwingUniverse.length).fill(0)
    const historyHash = digest({
      policyHash: receipt.policyHash,
      totalSessions: 0,
      observations: [],
    })
    const track: MacroSwingGrowthShadowTrack = {
      policyHash: receipt.policyHash,
      startedAt: frozenAt,
      lastFrozenAt: frozenAt,
      lastRevision: revision,
      lastSignalSession: receipt.signalSession,
      expectedExecutionSession: receipt.executionSession,
      lastWeights: receipt.weights,
      lastCloses: receipt.signalCloses,
      cash: 1,
      shares: initialShares,
      nav: 1,
      peakNav: 1,
      spyNav: 1,
      maxDrawdown: 0,
      totalSessions: 0,
      observations: [],
      historyHash,
    }
    const report: MacroSwingGrowthShadowReport = {
      mode: 'shadow',
      policyHash: receipt.policyHash,
      session: receipt.signalSession,
      executionSession: receipt.executionSession,
      observations: 0,
      nav: 1,
      cumulativeReturn: 0,
      spyCumulativeReturn: 0,
      cumulativeExcessReturnVsSpy: 0,
      maxDrawdown: 0,
      annualizedSharpe: null,
      annualizedCagr: null,
      latestDailyNetReturn: 0,
      latestGrossWeight: receipt.grossWeight,
      latestGrowthStockWeight: receipt.growthStockWeight,
      activePositionCount: receipt.activePositions.length,
      historyHash,
    }
    return { track, report }
  }

  // Fail closed on missed trading sessions: do not silently execute stale weights on a later open
  // or compress a multi-session gap into a single daily observation.
  if (receipt.signalSession !== prior.expectedExecutionSession) {
    return null
  }

  // Execute prior.lastWeights at this session's open (receipt.signalOpens) using the 6-pass self-financing
  // fixed-point cost solver matching replayMacroSwingGrowthReturns, then mark to market at receipt.signalCloses.
  // Reconcile persisted shares to the new BarAdjustment.All basis via prior.lastCloses / receipt.priorSignalCloses
  // so splits and dividends preserve exact economic continuity.
  const oneWayCostRate = shadowCostRoundTripBps / 20_000
  const target = prior.lastWeights
  const held = macroSwingUniverse.map((_, i) => {
    const q = prior.shares[i] ?? 0
    if (q === 0) return 0
    const adjustmentRatio = prior.lastCloses[i]! / receipt.priorSignalCloses[i]!
    return q * adjustmentRatio * receipt.signalOpens[i]!
  })
  const before = held.reduce((total, value) => total + value, prior.cash)
  const afterCosts = (capital: number) =>
    before - oneWayCostRate * target.reduce((sum, w, i) => sum + Math.abs(w * capital - held[i]!), 0)
  let post = before
  for (let pass = 0; pass < 6; pass++) post = afterCosts(post)
  if (!Number.isFinite(post) || post <= 0 || Math.abs(afterCosts(post) - post) > 2e-15 * before) {
    return null
  }

  const targetWeightSum = target.reduce((sum, w) => sum + w, 0)
  const nextCash = post * (1 - targetWeightSum)
  const nextShares = target.map((w, i) => (w === 0 ? 0 : (w * post) / receipt.signalOpens[i]!))
  if (nextShares.some((q, i) => !Number.isFinite(q) || (q === 0 && target[i] !== 0))) {
    return null
  }

  const closeGross = nextShares.reduce((sum, q, i) => (q === 0 ? sum : sum + q * receipt.signalCloses[i]!), 0)
  const nextNav = nextCash + closeGross
  const dailyNetReturn = nextNav / prior.nav - 1
  if (!Number.isFinite(dailyNetReturn) || dailyNetReturn <= -1) {
    return null
  }

  const grossShares = target.map((w, i) => (w === 0 ? 0 : (w * before) / receipt.signalOpens[i]!))
  const grossNav =
    before * (1 - targetWeightSum) +
    grossShares.reduce((sum, q, i) => (q === 0 ? sum : sum + q * receipt.signalCloses[i]!), 0)
  const dailyGrossReturn = grossNav / prior.nav - 1
  const dailyTurnover = before > 0 ? target.reduce((sum, w, i) => sum + Math.abs(w * post - held[i]!), 0) / before : 0

  const prevSpy = receipt.priorSignalCloses[asset.SPY]!
  const nextSpy = receipt.signalCloses[asset.SPY]!
  const spyDailyReturn = nextSpy / prevSpy - 1
  const nextSpyNav = prior.spyNav * (1 + spyDailyReturn)
  const peakNav = Math.max(prior.peakNav, nextNav)
  const drawdown = peakNav > 0 ? Math.max(0, 1 - nextNav / peakNav) : 0
  const maxDrawdown = Math.max(prior.maxDrawdown, drawdown)
  const totalSessions = prior.totalSessions + 1

  const observation: MacroSwingGrowthObservation = {
    sessionDate: receipt.signalSession,
    executionSession: receipt.executionSession,
    grossWeight: receipt.grossWeight,
    growthStockWeight: receipt.growthStockWeight,
    dailyTurnover,
    dailyGrossReturn,
    dailyNetReturn,
    spyDailyReturn,
    excessReturnVsSpy: dailyNetReturn - spyDailyReturn,
    nav: nextNav,
    spyNav: nextSpyNav,
    drawdown,
    receiptSha256: receipt.receiptSha256,
  }
  const observations = [...prior.observations, observation].slice(-macroSwingGrowthShadowPolicy.historySessions)

  const historyHash = digest({
    policyHash: receipt.policyHash,
    totalSessions,
    observations: observations.map((obs) => ({
      sessionDate: obs.sessionDate,
      receiptSha256: obs.receiptSha256,
      nav: obs.nav,
    })),
  })

  const track: MacroSwingGrowthShadowTrack = {
    policyHash: receipt.policyHash,
    startedAt: prior.startedAt,
    lastFrozenAt: frozenAt,
    lastRevision: revision,
    lastSignalSession: receipt.signalSession,
    expectedExecutionSession: receipt.executionSession,
    lastWeights: receipt.weights,
    lastCloses: receipt.signalCloses,
    cash: nextCash,
    shares: nextShares,
    nav: nextNav,
    peakNav,
    spyNav: nextSpyNav,
    maxDrawdown,
    totalSessions,
    observations,
    historyHash,
  }

  const returns = observations.map((obs) => obs.dailyNetReturn)
  const report: MacroSwingGrowthShadowReport = {
    mode: 'shadow',
    policyHash: receipt.policyHash,
    session: receipt.signalSession,
    executionSession: receipt.executionSession,
    observations: totalSessions,
    nav: nextNav,
    cumulativeReturn: nextNav - 1,
    spyCumulativeReturn: nextSpyNav - 1,
    cumulativeExcessReturnVsSpy: nextNav - nextSpyNav,
    maxDrawdown,
    annualizedSharpe: computeAnnualizedSharpe(returns),
    annualizedCagr: computeAnnualizedCagr(nextNav, totalSessions),
    latestDailyNetReturn: dailyNetReturn,
    latestGrossWeight: receipt.grossWeight,
    latestGrowthStockWeight: receipt.growthStockWeight,
    activePositionCount: receipt.activePositions.length,
    historyHash,
  }

  return { track, report }
}

const defaultDailyCompoundingPolicy: CompoundingPolicy = {
  scale: COMPOUNDING_SCALE.toString(),
  maxDrawdownMicros: '150000', // 15% portfolio CPPI drawdown barrier
  maxStepLossMicros: '50000', // 5% worst-case daily step loss
  maxLeverageMicros: COMPOUNDING_SCALE.toString(), // 1.0x unlevered cash gross cap
  kellyFractionMicros: '500000', // half-Kelly compounding conservatism
}

export interface DailyMetaAllocationSnapshot {
  readonly schemaVersion: 'bayn.daily-meta-allocation.v1'
  readonly sessionDate: string
  readonly computedAt: string
  readonly portfolioEquityMicros: string
  readonly portfolioPeakMicros: string
  readonly plan: MetaAllocationPlan
}

const toScoreMicros = (nav: number, baseScore: number): string => {
  const clampedNav = Number.isFinite(nav) && nav > 0 ? nav : 1
  const scaled = Math.max(100_000, Math.round(baseScore * clampedNav * 1_000_000))
  return String(scaled)
}

export const buildDailyMetaAllocationPlan = (input: {
  readonly sessionDate: string
  readonly computedAt: string
  readonly macroV3EquityCents: number | null
  readonly macroCanaryEquityCents: number | null
  readonly swingGrowthReport: MacroSwingGrowthShadowReport | null
  readonly priorPeakMicros?: bigint | undefined
}): DailyMetaAllocationSnapshot | null => {
  if (
    input.macroV3EquityCents === null ||
    !Number.isFinite(input.macroV3EquityCents) ||
    !(input.macroV3EquityCents > 0) ||
    input.macroCanaryEquityCents === null ||
    !Number.isFinite(input.macroCanaryEquityCents) ||
    !(input.macroCanaryEquityCents > 0)
  ) {
    return null
  }
  const v3Equity = Math.round(input.macroV3EquityCents)
  const canaryEquity = Math.round(input.macroCanaryEquityCents)
  const totalEquityCents = v3Equity + canaryEquity
  const wealthMicros = BigInt(totalEquityCents) * 10_000n
  const peakMicros =
    input.priorPeakMicros !== undefined && input.priorPeakMicros > wealthMicros ? input.priorPeakMicros : wealthMicros
  const maxStepCostMicros = (wealthMicros * 5n + 9_999n) / 10_000n

  const v3Nav = v3Equity / 1_000_000
  const canaryNav = canaryEquity / 1_000_000
  const swingNav = input.swingGrowthReport?.nav ?? 1
  const swingDecayed = (input.swingGrowthReport?.maxDrawdown ?? 0) >= 0.2

  const sleeves: MetaSleeveInput[] = [
    {
      sleeveId: 'macro-v3',
      scoreMicros: toScoreMicros(v3Nav, 1.0),
      promoted: true,
      decayed: false,
      killed: false,
      maxWeightMicros: '600000', // up to 60% promoted core sleeve
    },
    {
      sleeveId: 'macro-canary',
      scoreMicros: toScoreMicros(canaryNav, 0.8),
      promoted: true,
      decayed: false,
      killed: false,
      maxWeightMicros: '400000', // up to 40% promoted canary sleeve
    },
    {
      sleeveId: 'macro-swing-growth',
      scoreMicros: toScoreMicros(swingNav, 1.5), // higher base score reflecting 1.53 OOS Sharpe / 19% CAGR
      promoted: false,
      decayed: swingDecayed,
      killed: false,
      maxWeightMicros: '250000', // bounded by shadowMicroCapMicros until promoted
    },
  ]

  const result = computeDrawdownGuardedMetaPlan({
    policy: defaultDailyCompoundingPolicy,
    wealthMicros,
    peakMicros,
    maxStepCostMicros, // 5 bps of wealthMicros
    globalKill: false,
    aggregateExperimentCapMicros: 100_000n, // 10% aggregate unpromoted experiment budget
    shadowMicroCapMicros: 100_000n, // 10% single-sleeve shadow micro-cap
    sleeves,
  })
  if (Result.isFailure(result)) return null
  return {
    schemaVersion: 'bayn.daily-meta-allocation.v1',
    sessionDate: input.sessionDate,
    computedAt: input.computedAt,
    portfolioEquityMicros: wealthMicros.toString(),
    portfolioPeakMicros: peakMicros.toString(),
    plan: result.success,
  }
}
