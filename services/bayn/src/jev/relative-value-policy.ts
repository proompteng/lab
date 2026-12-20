import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { NonNegativeIntegerSchema, PositiveIntegerSchema, SymbolSchema, strictParseOptions } from '../schemas'
import { JevContractError } from './contract'

/**
 * Schema-validated, strictly causal laddered semiconductor laggard convergence policy.
 *
 * This module is intentionally standalone and does not mutate any pinned active Jev protocol
 * (`v44`..`v52`), risk policy, migration, or deployment manifest.
 */

export const relativeValuePolicySchemaVersion = 'bayn.jev-relative-value-policy.v1' as const

export const defaultSemiUniverse = Object.freeze(['AMD', 'AVGO', 'COHR', 'INTC', 'MRVL', 'MU', 'NVDA'] as const)
export const defaultSemiHedgeSymbol = 'SMH' as const

/** Exact Alpaca brokerage fee constants matching `intradayExecutionModel.fees`. */
export const alpacaRegulatoryFeeConstants = Object.freeze({
  catPerShareUsd: 0.000_003,
  secSellBps: 0.206,
  tafSellPerShareUsd: 0.000_195,
  tafSellMaxPerOrderUsd: 9.79,
} as const)

const PositiveFiniteSchema = Schema.Finite.check(Schema.isGreaterThan(0))
const NonNegativeFiniteSchema = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const UnitRateSchema = Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1))

export const JevRelativeValuePolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal(relativeValuePolicySchemaVersion),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  researchOnly: Schema.Boolean,
  universe: Schema.Array(SymbolSchema).check(Schema.isMinLength(2), Schema.isMaxLength(32)),
  hedgeSymbol: SymbolSchema,
  betaLookbackDays: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(60)),
  warmupDays: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(60)),
  betaBarIntervalMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(60)),
  betaMin: PositiveFiniteSchema.check(Schema.isLessThanOrEqualTo(5)),
  betaMax: PositiveFiniteSchema.check(Schema.isLessThanOrEqualTo(5)),
  entryThresholdsBps: Schema.Array(PositiveFiniteSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  exitThresholdBps: Schema.Finite.check(Schema.isBetween({ minimum: -1_000, maximum: 1_000 })),
  minHoldMinutes: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(390)),
  maxHoldMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(390)),
  startMinute: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(120)),
  entryCutoffMinutesBeforeClose: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(120)),
  stepMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(60)),
  executionDelayMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(15)),
  activeFullUtilization: Schema.Boolean,
  distinctSymbolsAcrossTranches: Schema.Boolean,
  maxGrossNotionalUsd: PositiveFiniteSchema,
  maxSymbolNotionalUsd: PositiveFiniteSchema,
  maxNetNotionalUsd: NonNegativeFiniteSchema,
  maxParticipationRate: UnitRateSchema,
}).check(
  Schema.makeFilter((policy) => {
    const issues: Schema.FilterIssue[] = []
    const uniqueUniverse = new Set(policy.universe)
    if (uniqueUniverse.size !== policy.universe.length) {
      issues.push({ path: ['universe'], issue: 'universe symbols must be unique' })
    }
    if (uniqueUniverse.has(policy.hedgeSymbol)) {
      issues.push({ path: ['hedgeSymbol'], issue: 'hedge symbol must not appear inside the long universe' })
    }
    if (policy.betaMin > policy.betaMax) {
      issues.push({ path: ['betaMin'], issue: 'betaMin must be <= betaMax' })
    }
    for (let i = 1; i < policy.entryThresholdsBps.length; i++) {
      if (policy.entryThresholdsBps[i]! < policy.entryThresholdsBps[i - 1]!) {
        issues.push({
          path: ['entryThresholdsBps', i],
          issue: 'entryThresholdsBps must be monotonically non-decreasing',
        })
      }
    }
    if (policy.exitThresholdBps >= policy.entryThresholdsBps[0]!) {
      issues.push({
        path: ['exitThresholdBps'],
        issue: 'exitThresholdBps must be strictly below the lowest entry threshold',
      })
    }
    if (policy.minHoldMinutes > policy.maxHoldMinutes) {
      issues.push({ path: ['minHoldMinutes'], issue: 'minHoldMinutes must be <= maxHoldMinutes' })
    }
    if (policy.maxSymbolNotionalUsd > policy.maxGrossNotionalUsd) {
      issues.push({
        path: ['maxSymbolNotionalUsd'],
        issue: 'maxSymbolNotionalUsd must be <= maxGrossNotionalUsd',
      })
    }
    if (policy.maxNetNotionalUsd > policy.maxGrossNotionalUsd) {
      issues.push({
        path: ['maxNetNotionalUsd'],
        issue: 'maxNetNotionalUsd must be <= maxGrossNotionalUsd',
      })
    }
    if (policy.distinctSymbolsAcrossTranches && policy.entryThresholdsBps.length > policy.universe.length) {
      issues.push({
        path: ['distinctSymbolsAcrossTranches'],
        issue: 'cannot require distinct symbols across more tranches than universe size',
      })
    }
    return issues
  }),
)

export type JevRelativeValuePolicy = typeof JevRelativeValuePolicySchema.Type

export const decodeRelativeValuePolicy = (input: unknown): Result.Result<JevRelativeValuePolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    JevRelativeValuePolicySchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Jev relative-value policy is invalid', cause })),
  )

export const relativeValuePolicyHash = (policy: JevRelativeValuePolicy): Result.Result<string, JevContractError> =>
  canonicalHashV1Result(policy).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Failed to compute relative-value policy hash', cause }),
    ),
  )

const baseV52SemiPolicy = Object.freeze({
  schemaVersion: relativeValuePolicySchemaVersion,
  universe: defaultSemiUniverse,
  hedgeSymbol: defaultSemiHedgeSymbol,
  betaLookbackDays: 10,
  warmupDays: 5,
  betaBarIntervalMinutes: 15,
  betaMin: 0.3,
  betaMax: 2.5,
  exitThresholdBps: 0,
  minHoldMinutes: 10,
  maxHoldMinutes: 180,
  startMinute: 5,
  entryCutoffMinutesBeforeClose: 10,
  stepMinutes: 1,
  executionDelayMinutes: 1,
  activeFullUtilization: true,
  distinctSymbolsAcrossTranches: false,
  maxGrossNotionalUsd: 180_000,
  maxSymbolNotionalUsd: 117_000,
  maxNetNotionalUsd: 100_000,
  maxParticipationRate: 0.25,
})

/** Primary Tier-1 preset: fully compliant with `bayn.execution-risk-policy.v6` Sandbox limits. */
export const v52SemiLaggardConvergencePolicy: JevRelativeValuePolicy = Result.getOrThrow(
  decodeRelativeValuePolicy({
    ...baseV52SemiPolicy,
    id: 'v52-semi-laggard-ladder-140-160-180',
    researchOnly: false,
    entryThresholdsBps: Object.freeze([140, 160, 180]),
  }),
)

/** Broad Tier-1 ladder preset spanning `[120, 150, 180]` bps. */
export const v52SemiLaggardBroadLadderPolicy: JevRelativeValuePolicy = Result.getOrThrow(
  decodeRelativeValuePolicy({
    ...baseV52SemiPolicy,
    id: 'v52-semi-laggard-ladder-120-150-180',
    researchOnly: false,
    entryThresholdsBps: Object.freeze([120, 150, 180]),
  }),
)

/** Minimal 2-slot distinct-symbol session-hold Tier-1 preset (zero max-hold tuning). */
export const v52SemiLaggardTwoSlotSessionPolicy: JevRelativeValuePolicy = Result.getOrThrow(
  decodeRelativeValuePolicy({
    ...baseV52SemiPolicy,
    id: 'v52-semi-laggard-2slot-160-session',
    researchOnly: false,
    entryThresholdsBps: Object.freeze([160, 160]),
    maxHoldMinutes: 385,
    distinctSymbolsAcrossTranches: true,
  }),
)

/**
 * Disclosed Tier-2 research-only preset scaled to Reg-T PDT intraday margin (~3.87x on $92.9k equity).
 * Requires separate risk-policy authorization before any PAPER or LIVE deployment.
 */
export const regTIntradayMarginSemiLaggardPolicy: JevRelativeValuePolicy = Result.getOrThrow(
  decodeRelativeValuePolicy({
    ...baseV52SemiPolicy,
    id: 'regt-360k-semi-laggard-ladder-140-160-180',
    researchOnly: true,
    entryThresholdsBps: Object.freeze([140, 160, 180]),
    maxGrossNotionalUsd: 360_000,
    maxSymbolNotionalUsd: 220_000,
    maxNetNotionalUsd: 120_000,
  }),
)

export type HedgeMode = 'smh' | 'peers'
export type SignalMode = 'laggard' | 'leader' | 'equal_weight_placebo'

export interface RelativeValueSlot {
  readonly symbol: string
  readonly entryMinute: number
  readonly beta: number
}

export interface RelativeValueFill {
  readonly minute: number
  readonly symbol: string
  readonly deltaShares: number
  readonly priceUsd: number
  readonly notionalUsd: number
  readonly regulatoryFeeUsd: number
  readonly slippageUsd: number
  readonly reason: 'rebalance' | 'eod_flatten'
}

export interface RelativeValueSessionInput {
  readonly date: string
  readonly policy: JevRelativeValuePolicy
  readonly betas: Readonly<Record<string, number>>
  /** Signal feed completed bar closes (`symbol -> minute -> number | null`). */
  readonly signalCloses: Readonly<Record<string, readonly (number | null)[]>>
  /** First observed bar open of TODAY's session on the signal feed (`symbol -> number | null`). */
  readonly signalFirstOpen: Readonly<Record<string, number | null>>
  /** Execution SIP feed bar opens (`symbol -> minute -> number | null`). */
  readonly execOpens: Readonly<Record<string, readonly (number | null)[]>>
  /** Execution SIP feed bar volumes (`symbol -> minute -> number`). */
  readonly execVolumes: Readonly<Record<string, readonly number[]>>
  readonly sessionLength: number
  readonly slippageBpsPerSide: number
  readonly hedgeMode?: HedgeMode
  readonly signalMode?: SignalMode
}

export interface RelativeValueSessionResult {
  readonly date: string
  readonly sessionLength: number
  readonly flattenMinute: number
  readonly grossPnlUsd: number
  readonly slippageUsd: number
  readonly regulatoryFeesUsd: number
  readonly netPnlUsd: number
  readonly turnoverUsd: number
  readonly rotations: number
  readonly maxGrossNotionalUsd: number
  readonly maxNetNotionalUsd: number
  readonly maxSymbolNotionalUsd: number
  readonly maxParticipationRate: number
  readonly endingShares: Readonly<Record<string, number>>
  readonly fills: readonly RelativeValueFill[]
}

/** Exact Alpaca brokerage regulatory fees for a single symbol order (negative `deltaShares` = sell). */
export const computeAlpacaRegulatoryFeesUsd = (deltaShares: number, priceUsd: number): number => {
  const absShares = Math.abs(deltaShares)
  if (absShares === 0 || !Number.isFinite(absShares) || !Number.isFinite(priceUsd) || priceUsd <= 0) {
    return 0
  }
  const cat = absShares * alpacaRegulatoryFeeConstants.catPerShareUsd
  if (deltaShares < 0) {
    const sec = absShares * priceUsd * (alpacaRegulatoryFeeConstants.secSellBps / 10_000)
    const taf = Math.min(
      alpacaRegulatoryFeeConstants.tafSellMaxPerOrderUsd,
      absShares * alpacaRegulatoryFeeConstants.tafSellPerShareUsd,
    )
    return cat + sec + taf
  }
  return cat
}

const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value))

/**
 * Estimate strictly causal rolling OLS sector betas from prior completed sessions only.
 * Mirrors `np.cov(r_i, r_b, ddof=1) / (np.var(r_b, ddof=0) + 1e-6)` clipped to `[betaMin, betaMax]`.
 */
export const estimateCausalSectorBetas = (
  priorSessionsCloses: readonly Readonly<Record<string, readonly (number | null)[]>>[],
  policy: Pick<
    JevRelativeValuePolicy,
    'universe' | 'hedgeSymbol' | 'betaLookbackDays' | 'betaBarIntervalMinutes' | 'betaMin' | 'betaMax'
  >,
): Readonly<Record<string, number>> => {
  const window = priorSessionsCloses.slice(-policy.betaLookbackDays)
  const interval = policy.betaBarIntervalMinutes
  const allSyms = [...policy.universe, policy.hedgeSymbol]

  const rows: number[][] = []
  const symIdx = new Map<string, number>()
  for (let i = 0; i < allSyms.length; i++) {
    symIdx.set(allSyms[i]!, i)
  }

  for (const session of window) {
    const bench = session[policy.hedgeSymbol]
    if (bench === undefined) continue
    const maxLen = bench.length
    for (let m = interval; m < maxLen; m += interval) {
      const row = Array.from<number>({ length: allSyms.length })
      let valid = true
      for (let i = 0; i < allSyms.length; i++) {
        const series = session[allSyms[i]!]
        const prev = series?.[m - interval]
        const curr = series?.[m]
        if (
          prev == null ||
          curr == null ||
          prev <= 0 ||
          curr <= 0 ||
          !Number.isFinite(prev) ||
          !Number.isFinite(curr)
        ) {
          valid = false
          break
        }
        row[i] = Math.log(curr / prev) * 10_000
      }
      if (valid) rows.push(row)
    }
  }

  const betas: Record<string, number> = {}
  const n = rows.length
  const bCol = symIdx.get(policy.hedgeSymbol)!
  if (n < 2) {
    for (const symbol of policy.universe) betas[symbol] = 1
    return Object.freeze(betas)
  }

  let meanB = 0
  for (let r = 0; r < n; r++) meanB += rows[r]![bCol]!
  meanB /= n

  let sumSqB = 0
  for (let r = 0; r < n; r++) {
    const db = rows[r]![bCol]! - meanB
    sumSqB += db * db
  }
  const varBPop = sumSqB / n + 1e-6

  for (const symbol of policy.universe) {
    const sCol = symIdx.get(symbol)!
    let meanS = 0
    for (let r = 0; r < n; r++) meanS += rows[r]![sCol]!
    meanS /= n
    let sumProd = 0
    for (let r = 0; r < n; r++) {
      sumProd += (rows[r]![sCol]! - meanS) * (rows[r]![bCol]! - meanB)
    }
    const covSample = sumProd / (n - 1)
    betas[symbol] = clamp(covSample / varBPop, policy.betaMin, policy.betaMax)
  }
  return Object.freeze(betas)
}

/**
 * Compute intraday beta-adjusted residual lag in bps relative to today's first observed bar open.
 * Positive `lagBps` indicates the stock is lagging `hedgeSymbol` on a beta-adjusted basis.
 */
export const computeIntradaySectorResidualsBps = (
  signalBarClose: Readonly<Record<string, number | null>>,
  sessionFirstOpen: Readonly<Record<string, number | null>>,
  betas: Readonly<Record<string, number>>,
  policy: Pick<JevRelativeValuePolicy, 'universe' | 'hedgeSymbol'>,
  signalMode: SignalMode = 'laggard',
): Readonly<Record<string, number>> => {
  const result: Record<string, number> = {}
  const bClose = signalBarClose[policy.hedgeSymbol]
  const bOpen = sessionFirstOpen[policy.hedgeSymbol]
  if (bClose == null || bOpen == null || bClose <= 0 || bOpen <= 0) {
    return Object.freeze(result)
  }
  const rb = Math.log(bClose / bOpen) * 10_000
  for (const symbol of policy.universe) {
    const sClose = signalBarClose[symbol]
    const sOpen = sessionFirstOpen[symbol]
    if (sClose == null || sOpen == null || sClose <= 0 || sOpen <= 0) continue
    const beta = betas[symbol] ?? 1
    const rs = Math.log(sClose / sOpen) * 10_000
    const rawLag = -(rs - beta * rb)
    result[symbol] = signalMode === 'leader' ? -rawLag : rawLag
  }
  return Object.freeze(result)
}

/**
 * Build beta-neutral portfolio weights for active tranches, enforcing the per-symbol notional cap.
 */
export const computeTargetWeights = (
  activeSlots: readonly RelativeValueSlot[],
  betas: Readonly<Record<string, number>>,
  policy: Pick<
    JevRelativeValuePolicy,
    | 'universe'
    | 'hedgeSymbol'
    | 'entryThresholdsBps'
    | 'activeFullUtilization'
    | 'maxGrossNotionalUsd'
    | 'maxSymbolNotionalUsd'
  >,
  hedgeMode: HedgeMode = 'smh',
): Readonly<Record<string, number>> => {
  const weights: Record<string, number> = {}
  for (const symbol of policy.universe) weights[symbol] = 0
  weights[policy.hedgeSymbol] = 0

  if (activeSlots.length === 0) return Object.freeze(weights)

  const denom = policy.activeFullUtilization ? activeSlots.length : policy.entryThresholdsBps.length
  const heldSymbols = new Set(activeSlots.map((slot) => slot.symbol))

  for (const slot of activeSlots) {
    const bi = slot.beta
    if (hedgeMode === 'smh') {
      weights[slot.symbol] = (weights[slot.symbol] ?? 0) + 1 / (1 + bi) / denom
      weights[policy.hedgeSymbol] = (weights[policy.hedgeSymbol] ?? 0) - bi / (1 + bi) / denom
    } else {
      const peers = policy.universe.filter((sym) => !heldSymbols.has(sym))
      if (peers.length === 0) continue
      const avgPeerBeta = peers.reduce((acc, sym) => acc + (betas[sym] ?? 1), 0) / peers.length
      const ratio = bi / Math.max(0.3, avgPeerBeta)
      weights[slot.symbol] = (weights[slot.symbol] ?? 0) + 1 / (1 + ratio) / denom
      const peerWeight = -(ratio / (1 + ratio)) / (denom * peers.length)
      for (const peer of peers) {
        weights[peer] = (weights[peer] ?? 0) + peerWeight
      }
    }
  }

  let maxAbsW = 0
  for (const value of Object.values(weights)) {
    const absW = Math.abs(value)
    if (absW > maxAbsW) maxAbsW = absW
  }
  if (policy.maxGrossNotionalUsd * maxAbsW > policy.maxSymbolNotionalUsd && maxAbsW > 0) {
    const scale = policy.maxSymbolNotionalUsd / (policy.maxGrossNotionalUsd * maxAbsW)
    for (const symbol of Object.keys(weights)) {
      weights[symbol] = weights[symbol]! * scale
    }
  }
  return Object.freeze(weights)
}

/**
 * Simulate one intraday session strictly causally on completed 1m bars.
 * - Signal at completed minute `t` close -> execute at SIP bar open `t + executionDelayMinutes`.
 * - Whole shares truncated toward zero, capped by `floor(maxParticipationRate * SIP_volume[fillT - 1])`.
 * - Unconditional flat exit at SIP bar open `sessionLength - 2` (handles early-close 210m days).
 */
export const simulateCausalRelativeValueSession = (input: RelativeValueSessionInput): RelativeValueSessionResult => {
  const { policy, sessionLength, slippageBpsPerSide } = input
  const hedgeMode: HedgeMode = input.hedgeMode ?? 'smh'
  const signalMode: SignalMode = input.signalMode ?? 'laggard'
  if (signalMode === 'equal_weight_placebo' && hedgeMode !== 'smh') {
    throw new Error('equal_weight_placebo signal mode only supports hedgeMode="smh"')
  }
  const delay = policy.executionDelayMinutes
  if (!Number.isInteger(delay) || delay < 1) {
    throw new Error(`executionDelayMinutes must be a positive integer, got ${delay}`)
  }
  const allSyms = [...policy.universe, policy.hedgeSymbol]
  const flattenMinute = Math.max(0, sessionLength - 2)
  const numTranches = policy.entryThresholdsBps.length
  const slots: (RelativeValueSlot | null)[] = Array.from({ length: numTranches }, () => null)
  const slotFilledMinute: (number | null)[] = Array.from({ length: numTranches }, () => null)
  const exitingSymbols = new Set<string>()

  const shares: Record<string, number> = {}
  for (const sym of allSyms) shares[sym] = 0

  let grossCashFlow = 0
  let slippageUsd = 0
  let regulatoryFeesUsd = 0
  let turnoverUsd = 0
  let rotations = 0
  let maxGrossNotionalUsd = 0
  let maxNetNotionalUsd = 0
  let maxSymbolNotionalUsd = 0
  let maxParticipationRate = 0
  const pendingOrders: Array<{ fillMinute: number; weights: Readonly<Record<string, number>> }> = []
  let activeRetryWeights: Readonly<Record<string, number>> | null = null
  const fills: RelativeValueFill[] = []

  const updateExposureMaximaFromPrices = (
    positions: Readonly<Record<string, number>>,
    prices: Readonly<Record<string, number>>,
  ): void => {
    let grossNotional = 0
    let netNotional = 0
    let symMaxNotional = 0
    for (const sym of allSyms) {
      const pos = positions[sym] ?? 0
      if (pos === 0) continue
      const px = prices[sym]
      if (px == null || !Number.isFinite(px) || px <= 0) continue
      const posNotional = pos * px
      grossNotional += Math.abs(posNotional)
      netNotional += posNotional
      if (Math.abs(posNotional) > symMaxNotional) symMaxNotional = Math.abs(posNotional)
    }
    if (grossNotional > maxGrossNotionalUsd) maxGrossNotionalUsd = grossNotional
    if (Math.abs(netNotional) > maxNetNotionalUsd) maxNetNotionalUsd = Math.abs(netNotional)
    if (symMaxNotional > maxSymbolNotionalUsd) maxSymbolNotionalUsd = symMaxNotional
  }

  const markOpenPositionsAtMinute = (minute: number): void => {
    if (minute < 0 || minute >= sessionLength) return
    const anyOpen = allSyms.some((sym) => (shares[sym] ?? 0) !== 0)
    if (!anyOpen) return
    const prices: Record<string, number> = {}
    for (const sym of allSyms) {
      if ((shares[sym] ?? 0) === 0) continue
      const px = input.execOpens[sym]?.[minute]
      if (px != null && Number.isFinite(px) && px > 0) prices[sym] = px
    }
    updateExposureMaximaFromPrices(shares, prices)
  }

  const portfolioWithinLimits = (
    positions: Readonly<Record<string, number>>,
    prices: Readonly<Record<string, number>>,
  ): boolean => {
    let grossNotional = 0
    let netNotional = 0
    for (const sym of allSyms) {
      const pos = positions[sym] ?? 0
      if (pos === 0) continue
      const notional = pos * prices[sym]!
      if (Math.abs(notional) > policy.maxSymbolNotionalUsd + 1e-6) return false
      grossNotional += Math.abs(notional)
      netNotional += notional
    }
    return (
      grossNotional <= policy.maxGrossNotionalUsd + 1e-6 && Math.abs(netNotional) <= policy.maxNetNotionalUsd + 1e-6
    )
  }

  const applyTargetWeights = (
    targetWeights: Readonly<Record<string, number>>,
    fillMinute: number,
    reason: 'rebalance' | 'eod_flatten',
  ): boolean => {
    const prices: Record<string, number> = {}
    for (const sym of allSyms) {
      const relevant =
        reason === 'eod_flatten'
          ? (shares[sym] ?? 0) !== 0
          : (shares[sym] ?? 0) !== 0 || (targetWeights[sym] ?? 0) !== 0
      if (!relevant) continue
      const px = input.execOpens[sym]?.[fillMinute]
      if (px == null || !Number.isFinite(px) || px <= 0) {
        if (reason === 'eod_flatten') {
          throw new Error(
            `Missing execution price for held symbol ${sym} at flatten minute ${fillMinute} on ${input.date}`,
          )
        }
        return false
      }
      prices[sym] = px
    }

    if (reason === 'eod_flatten') {
      updateExposureMaximaFromPrices(shares, prices)
    }

    const deltas: Record<string, number> = {}
    const nextShares: Record<string, number> = {}
    let fullyReachedTarget = true
    let anyChange = false

    if (reason === 'eod_flatten') {
      for (const sym of allSyms) {
        const curSh = shares[sym] ?? 0
        deltas[sym] = -curSh
        nextShares[sym] = 0
        if (curSh !== 0) anyChange = true
      }
    } else {
      const desiredShares: Record<string, number> = {}
      const reduceDeltas: Record<string, number> = {}
      const openDeltas: Record<string, number> = {}
      let anyOpen = false

      for (const sym of allSyms) {
        const curSh = shares[sym] ?? 0
        const px = prices[sym]
        if (px == null) {
          desiredShares[sym] = curSh
          reduceDeltas[sym] = 0
          openDeltas[sym] = 0
          continue
        }
        const targetSh = Math.trunc(((targetWeights[sym] ?? 0) * policy.maxGrossNotionalUsd) / px)
        desiredShares[sym] = targetSh
        const rawDelta = targetSh - curSh
        const prevVol = input.execVolumes[sym]?.[Math.max(0, fillMinute - 1)] ?? 0
        const cap = prevVol > 0 && Number.isFinite(prevVol) ? Math.floor(policy.maxParticipationRate * prevVol) : 0
        const cappedDelta = Math.abs(rawDelta) > cap ? Math.sign(rawDelta) * cap : rawDelta

        // Split capped delta into risk-reducing portion (always allowed) and risk-increasing portion (headroom-gated).
        let red = 0
        let opn = 0
        if (curSh === 0) {
          opn = cappedDelta
        } else if (Math.sign(cappedDelta) === -Math.sign(curSh)) {
          if (Math.abs(cappedDelta) <= Math.abs(curSh)) {
            red = cappedDelta
          } else {
            red = -curSh
            opn = cappedDelta + curSh
          }
        } else {
          opn = cappedDelta
        }
        reduceDeltas[sym] = red
        openDeltas[sym] = opn
        if (opn !== 0) anyOpen = true
      }

      // Compute reduced-only baseline portfolio.
      const baseShares: Record<string, number> = {}
      for (const sym of allSyms) baseShares[sym] = (shares[sym] ?? 0) + reduceDeltas[sym]!

      let alpha = 0
      if (anyOpen) {
        const fullShares: Record<string, number> = {}
        for (const sym of allSyms) fullShares[sym] = baseShares[sym]! + openDeltas[sym]!
        if (portfolioWithinLimits(fullShares, prices)) {
          alpha = 1
        } else if (portfolioWithinLimits(baseShares, prices)) {
          let lo = 0
          let hi = 1
          for (let iter = 0; iter < 32; iter++) {
            const mid = 0.5 * (lo + hi)
            const cand: Record<string, number> = {}
            for (const sym of allSyms) {
              cand[sym] = baseShares[sym]! + Math.trunc(mid * openDeltas[sym]!)
            }
            if (portfolioWithinLimits(cand, prices)) {
              lo = mid
            } else {
              hi = mid
            }
          }
          alpha = lo
        }
      }

      for (const sym of allSyms) {
        const appliedOpen = alpha === 1 ? openDeltas[sym]! : alpha === 0 ? 0 : Math.trunc(alpha * openDeltas[sym]!)
        const delta = reduceDeltas[sym]! + appliedOpen
        const nxt = (shares[sym] ?? 0) + delta
        deltas[sym] = delta
        nextShares[sym] = nxt
        if (delta !== 0) anyChange = true
        if (nxt !== desiredShares[sym]!) fullyReachedTarget = false
      }
    }

    if (!anyChange) return fullyReachedTarget

    for (const sym of allSyms) {
      const delta = deltas[sym]!
      const pos = nextShares[sym]!
      if (delta !== 0) {
        const px = prices[sym]!
        const notional = Math.abs(delta) * px
        const regFee = computeAlpacaRegulatoryFeesUsd(delta, px)
        const slip = notional * (slippageBpsPerSide / 10_000)
        grossCashFlow -= delta * px
        turnoverUsd += notional
        regulatoryFeesUsd += regFee
        slippageUsd += slip
        const fillVol = input.execVolumes[sym]?.[fillMinute] ?? 0
        if (fillVol > 0) {
          const part = Math.abs(delta) / fillVol
          if (part > maxParticipationRate) maxParticipationRate = part
        }
        fills.push({
          minute: fillMinute,
          symbol: sym,
          deltaShares: delta,
          priceUsd: px,
          notionalUsd: notional,
          regulatoryFeeUsd: regFee,
          slippageUsd: slip,
          reason,
        })
      }
      shares[sym] = pos
    }

    if (reason === 'rebalance') {
      updateExposureMaximaFromPrices(shares, prices)
    }

    return fullyReachedTarget
  }

  const endMinute = sessionLength - policy.entryCutoffMinutesBeforeClose
  const loopEnd = Math.max(policy.startMinute, flattenMinute)
  for (let m = policy.startMinute; m < loopEnd; m++) {
    // Execute scheduled delayed orders when the simulation clock reaches their fill minute.
    while (pendingOrders.length > 0 && pendingOrders[0]!.fillMinute <= m) {
      activeRetryWeights = pendingOrders.shift()!.weights
    }
    if (activeRetryWeights !== null) {
      const done = applyTargetWeights(activeRetryWeights, m, 'rebalance')
      if (done) activeRetryWeights = null
    }

    for (let k = 0; k < numTranches; k++) {
      const slot = slots[k]
      if (
        slot != null &&
        slotFilledMinute[k] === null &&
        m >= slot.entryMinute + delay &&
        (shares[slot.symbol] ?? 0) > 0
      ) {
        slotFilledMinute[k] = m
      }
    }
    for (const sym of exitingSymbols) {
      if ((shares[sym] ?? 0) <= 0) exitingSymbols.delete(sym)
    }

    // Mark open inventory strictly at the current simulation minute open.
    markOpenPositionsAtMinute(m)

    if ((m - policy.startMinute) % policy.stepMinutes !== 0) continue

    const allowNewEntries = m < endMinute
    const fillMinute = m + delay
    const barClose: Record<string, number | null> = {}
    for (const sym of allSyms) {
      barClose[sym] = input.signalCloses[sym]?.[m] ?? null
    }
    const lags = computeIntradaySectorResidualsBps(barClose, input.signalFirstOpen, input.betas, policy, signalMode)
    const eligibleSyms = policy.universe.filter((sym) => Object.hasOwn(lags, sym))

    if (signalMode === 'equal_weight_placebo') {
      if (m === policy.startMinute && allowNewEntries && eligibleSyms.length > 0) {
        const placeboWeights: Record<string, number> = {}
        for (const sym of allSyms) placeboWeights[sym] = 0
        for (const sym of eligibleSyms) {
          const bi = input.betas[sym] ?? 1
          placeboWeights[sym] = (placeboWeights[sym] ?? 0) + 1 / (1 + bi)
          placeboWeights[policy.hedgeSymbol] = (placeboWeights[policy.hedgeSymbol] ?? 0) - bi / (1 + bi)
        }
        const sumAbs = Object.values(placeboWeights).reduce((acc, v) => acc + Math.abs(v), 0)
        if (sumAbs > 0) {
          for (const sym of Object.keys(placeboWeights)) {
            placeboWeights[sym] = placeboWeights[sym]! / sumAbs
          }
          rotations += 1
          if (fillMinute < flattenMinute) {
            pendingOrders.push({ fillMinute, weights: placeboWeights })
          }
        }
      }
      continue
    }

    let changed = false
    for (let k = 0; k < numTranches; k++) {
      const threshold = policy.entryThresholdsBps[k]!
      const cur = slots[k]
      let exitedThisBar = false
      if (cur != null) {
        const filledAt = slotFilledMinute[k] ?? null
        const hasLag = Object.hasOwn(lags, cur.symbol)
        const curLag = hasLag ? lags[cur.symbol]! : undefined
        const convergenceExit =
          filledAt !== null &&
          m - filledAt >= policy.minHoldMinutes &&
          curLag !== undefined &&
          curLag <= policy.exitThresholdBps
        const maxHoldExit =
          filledAt !== null ? m - filledAt >= policy.maxHoldMinutes : m - cur.entryMinute >= policy.maxHoldMinutes
        if (convergenceExit || maxHoldExit) {
          slots[k] = null
          slotFilledMinute[k] = null
          changed = true
          exitedThisBar = true
          const stillActiveInOtherSlot = slots.some((s) => s?.symbol === cur.symbol)
          if (!stillActiveInOtherSlot && (shares[cur.symbol] ?? 0) > 0) {
            exitingSymbols.add(cur.symbol)
          }
        }
      }
      if (allowNewEntries && !exitedThisBar && slots[k] == null && eligibleSyms.length > 0) {
        const taken = policy.distinctSymbolsAcrossTranches
          ? new Set(slots.filter((s): s is RelativeValueSlot => s !== null).map((s) => s.symbol))
          : null
        const candidates = eligibleSyms.filter((sym) => !exitingSymbols.has(sym) && (taken === null || !taken.has(sym)))
        if (candidates.length === 0) continue
        let bestSym = candidates[0]!
        let bestLag = lags[bestSym]!
        for (let i = 1; i < candidates.length; i++) {
          const sym = candidates[i]!
          const symLag = lags[sym]!
          if (symLag > bestLag || (symLag === bestLag && sym < bestSym)) {
            bestSym = sym
            bestLag = symLag
          }
        }
        if (bestLag >= threshold) {
          slots[k] = {
            symbol: bestSym,
            entryMinute: m,
            beta: input.betas[bestSym] ?? 1,
          }
          slotFilledMinute[k] = null
          changed = true
          rotations += 1
        }
      }
    }

    if (changed && fillMinute < flattenMinute) {
      const active = slots.filter((s): s is RelativeValueSlot => s !== null)
      pendingOrders.push({
        fillMinute,
        weights: computeTargetWeights(active, input.betas, policy, hedgeMode),
      })
    }
  }

  applyTargetWeights({}, flattenMinute, 'eod_flatten')

  return {
    date: input.date,
    sessionLength,
    flattenMinute,
    grossPnlUsd: grossCashFlow,
    slippageUsd,
    regulatoryFeesUsd,
    netPnlUsd: grossCashFlow - slippageUsd - regulatoryFeesUsd,
    turnoverUsd,
    rotations,
    maxGrossNotionalUsd,
    maxNetNotionalUsd,
    maxSymbolNotionalUsd,
    maxParticipationRate,
    endingShares: Object.freeze(shares),
    fills: Object.freeze(fills),
  }
}
