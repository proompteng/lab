import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { Result } from 'effect'

import { activeStrategyName, loadActiveStrategyProtocol } from '../../strategy'
import {
  defaultXenonIntradayCorePolicy,
  decodeXenonIntradayCorePolicy,
  makeXenonIntradayCorePolicy,
  prenoonXenonIntradayCorePolicy,
  resolveXenonEffectiveSizingLimits,
  XENON_BASE_RISK_MULTIPLIER,
  XENON_TRIPLE_RISK_MULTIPLIER,
  xenonIntradayCoreIdentity,
  xenonIntradayCorePolicyHash,
  xenonIntradayCoreSchemaVersion,
} from './policy'
import {
  planXenonProtectiveBracket,
  roundHalfToEven,
  usdToMicros,
  XenonIntradayCorePlanner,
  type XenonBarInput,
  type XenonOpenPosition,
  type XenonPrevDaySummary,
  type XenonSymbolMeta,
} from './signals'

interface GoldenOrder {
  readonly action: 'ENTER' | 'EXIT'
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT' | null
  readonly notionalUsd: number | null
  readonly stopPrice: number | null
  readonly maxHoldMinutes: number | null
  readonly tag: string
}

interface GoldenStep {
  readonly m: number
  readonly totalMinutes: number
  readonly positions: readonly XenonOpenPosition[]
  readonly orders: readonly GoldenOrder[]
}

interface GoldenStepPanel {
  readonly o0?: readonly (number | null)[]
  readonly c0?: readonly (number | null)[]
  readonly cm?: readonly (number | null)[]
  readonly vm?: readonly (number | null)[]
  readonly c150?: readonly (number | null)[]
  readonly closes0to29?: readonly (readonly (number | null)[])[]
  readonly val0?: readonly boolean[]
  readonly valM?: readonly boolean[]
  readonly val150?: readonly boolean[]
}

interface GoldenDayPanel {
  readonly date: string
  readonly equityUsd: number
  readonly totalMinutes: number
  readonly flattenBeforeCloseMinutes: number
  readonly hasPrevDay: boolean
  readonly prevDay: XenonPrevDaySummary | null
  readonly sessionEnd: {
    readonly closes: readonly (number | null)[]
    readonly rangeBps: readonly (number | null)[]
    readonly volumes: readonly (number | null)[]
  }
  readonly stepPanels: Readonly<Record<string, GoldenStepPanel>>
}

interface GoldenPreset {
  readonly sourceRunId: string
  readonly sourceStrategySha256: string
  readonly dailyNet182: number
  readonly tradesTotal: number
  readonly days: readonly {
    readonly date: string
    readonly equityUsd: number
    readonly totalMinutes: number
    readonly flattenBeforeCloseMinutes: number
    readonly hasPrevDay: boolean
    readonly steps: readonly GoldenStep[]
  }[]
}

interface GoldenFixture {
  readonly schemaVersion: string
  readonly dataNotice: string
  readonly harnessV2Sha256: string
  readonly nSessions: number
  readonly dateRange: readonly [string, string]
  readonly symbols: readonly XenonSymbolMeta[]
  readonly panels: readonly GoldenDayPanel[]
  readonly presets: Readonly<Record<'v2d_2phase' | 'v2c_prenoon', GoldenPreset>>
}

/**
 * Pinned cryptographic parity receipts verified against the private authentic 182-session
 * April 1 - December 18, 2026 research archive retained in private storage (excluded from public git).
 * Supply `XENON_GOLDEN_182D_PATH=/path/to/6fe420d99a724150e624ba4d7218b487ecc092895477c760508bcb66fb60fb23.json.gz`
 * to execute the private archive replay test (explicitly skipped when unset; fails closed on missing file or digest mismatch).
 */
const AUTHENTIC_182D_GOLDEN_ARCHIVE_URI =
  's3://agents-artifacts/bayn-research-results/BAYN-JEV-20261220-XENON/6fe420d99a724150e624ba4d7218b487ecc092895477c760508bcb66fb60fb23.json.gz'
const AUTHENTIC_182D_GOLDEN_ARCHIVE_SHA256 = '6fe420d99a724150e624ba4d7218b487ecc092895477c760508bcb66fb60fb23'

const AUTHENTIC_182D_GOLDEN_RECEIPTS = {
  v2d_2phase: {
    sourceRunId: '380d8c16-79ca-4479-b38e-08c64b7a915c',
    sourceStrategySha256: '3a7b1fef63a2dd7e6999bd499e1f7d15e89a37fdee359760a3583ae096cd3321',
    totalOrders: 1810,
    enterOrders: 1287,
    exitOrders: 523,
    orderStreamSha256: 'f0db2b174205115f4a064f01ab281410f2f1fd68d1509f16d87a02f65045bb48',
  },
  v2c_prenoon: {
    sourceRunId: '2a6ca1bd-0625-4b79-8b7b-d4fadfbcdbbe',
    sourceStrategySha256: '65ef33a5e2088601623680a88ed1f2119166282eedd4a7164c4de03bea690683',
    totalOrders: 898,
    enterOrders: 822,
    exitOrders: 76,
    orderStreamSha256: 'aeaf965a59947a72a6675ecf939312bf2920447905201f07ed5ed9fe100fb402',
  },
} as const

/**
 * SYNTHETIC-ONLY CI parity digests (zero market data; PRNG `xorshift32(0x58454E4F)` over 182 synthetic
 * sessions exercising all 10 tags, half-days, and `hasPrevDay=false` continuity breaks).
 * Kept strictly separate from authentic 182-session golden parity above.
 */
const SYNTHETIC_182D_EXPECTED = {
  v2d_2phase: {
    orders: 1780,
    sha256: 'b0224ce3fc1886f3872e0e80da802a8b3a2b3845d39ebcd8bd58ee4fe40055f9',
    tagCounts: {
      F1_DIR_ETF: 91,
      F1_DIR_SEMI: 182,
      F1_MEGA_HEDGE: 91,
      F3_W1A_L: 182,
      F3_W1A_S: 182,
      F3_W1B_DROP: 91,
      F3_W1B_ETF: 91,
      P2_EXIT: 435,
      P2_MID_ETF: 145,
      P2_MID_SEMI: 290,
    },
  },
  v2c_prenoon: {
    orders: 910,
    sha256: '6bd187016c0849439e12c0e593d4340e3dcd6e3efc16f31ceae1dc3517725c41',
    tagCounts: {
      F1_DIR_ETF: 91,
      F1_DIR_SEMI: 182,
      F1_MEGA_HEDGE: 91,
      F3_W1A_L: 182,
      F3_W1A_S: 182,
      F3_W1B_DROP: 91,
      F3_W1B_ETF: 91,
    },
  },
} as const

const SYNTHETIC_SYMBOLS: readonly XenonSymbolMeta[] = [
  { symbol: 'AAPL', cluster: 'MEGACAP_TECH', baseHalfSpreadBps: 0.85, tobUsd: 45_000 },
  { symbol: 'AMD', cluster: 'SEMICONDUCTORS', baseHalfSpreadBps: 1.5, tobUsd: 25_000 },
  { symbol: 'AMZN', cluster: 'MEGACAP_TECH', baseHalfSpreadBps: 1.25, tobUsd: 30_000 },
  { symbol: 'AVGO', cluster: 'SEMICONDUCTORS', baseHalfSpreadBps: 1.25, tobUsd: 28_000 },
  { symbol: 'COHR', cluster: 'SEMICONDUCTORS', baseHalfSpreadBps: 2.5, tobUsd: 15_000 },
  { symbol: 'GOOGL', cluster: 'MEGACAP_TECH', baseHalfSpreadBps: 1.25, tobUsd: 30_000 },
  { symbol: 'INTC', cluster: 'SEMICONDUCTORS', baseHalfSpreadBps: 1.25, tobUsd: 35_000 },
  { symbol: 'IWM', cluster: 'BROAD_INDEX', baseHalfSpreadBps: 0.4, tobUsd: 180_000 },
  { symbol: 'META', cluster: 'MEGACAP_TECH', baseHalfSpreadBps: 2.0, tobUsd: 35_000 },
  { symbol: 'MRVL', cluster: 'SEMICONDUCTORS', baseHalfSpreadBps: 2.5, tobUsd: 15_000 },
  { symbol: 'MSFT', cluster: 'MEGACAP_TECH', baseHalfSpreadBps: 1.35, tobUsd: 35_000 },
  { symbol: 'MU', cluster: 'SEMICONDUCTORS', baseHalfSpreadBps: 2.0, tobUsd: 20_000 },
  { symbol: 'NFLX', cluster: 'MEGACAP_TECH', baseHalfSpreadBps: 1.25, tobUsd: 30_000 },
  { symbol: 'NVDA', cluster: 'SEMICONDUCTORS', baseHalfSpreadBps: 0.85, tobUsd: 45_000 },
  { symbol: 'QQQ', cluster: 'BROAD_INDEX', baseHalfSpreadBps: 0.4, tobUsd: 180_000 },
  { symbol: 'SMH', cluster: 'SEMICONDUCTORS', baseHalfSpreadBps: 1.25, tobUsd: 35_000 },
  { symbol: 'TSLA', cluster: 'MEGACAP_TECH', baseHalfSpreadBps: 1.5, tobUsd: 28_000 },
]

const sha256Utf8 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

const loadVerifiedAuthenticGoldenArchive = (archivePath: string): GoldenFixture => {
  if (!existsSync(archivePath)) {
    throw new Error(`Configured XENON_GOLDEN_182D_PATH does not exist: ${archivePath}`)
  }
  const gzBytes = readFileSync(archivePath)
  const digest = createHash('sha256').update(gzBytes).digest('hex')
  if (digest !== AUTHENTIC_182D_GOLDEN_ARCHIVE_SHA256) {
    throw new Error(
      `Authentic 182d golden archive SHA-256 mismatch: expected ${AUTHENTIC_182D_GOLDEN_ARCHIVE_SHA256}, got ${digest}`,
    )
  }
  return JSON.parse(gunzipSync(gzBytes).toString('utf8')) as GoldenFixture
}

const makeXorshift32 = (seed: number): (() => number) => {
  let x = seed >>> 0
  return () => {
    x = (x ^ ((x << 13) >>> 0)) >>> 0
    x = (x ^ (x >>> 17)) >>> 0
    x = (x ^ ((x << 5) >>> 0)) >>> 0
    return x / 4294967296.0
  }
}

interface SyntheticSessionData {
  readonly sessionIdx: number
  readonly date: string
  readonly totalMin: number
  readonly hasPrevDay: boolean
  readonly prevDay: XenonPrevDaySummary | null
  readonly o0: readonly number[]
  readonly c0: readonly number[]
  readonly c1: readonly number[]
  readonly v1: readonly number[]
  readonly c29: readonly number[]
  readonly v29: readonly number[]
  readonly c150: readonly number[]
  readonly c180: readonly number[]
  readonly v180: readonly number[]
  readonly closes0to29: readonly (readonly number[])[]
  readonly sessionEnd: {
    readonly closes: readonly number[]
    readonly rangeBps: readonly number[]
    readonly volumes: readonly number[]
  }
}

const generateSynthetic182Sessions = (): readonly SyntheticSessionData[] => {
  const nextRng = makeXorshift32(0x58454e4f)
  const nSym = SYNTHETIC_SYMBOLS.length
  const prices = Array.from({ length: nSym }, (_, i) => 120.0 + 18.0 * i)
  let prevDay: XenonPrevDaySummary | null = null
  const sessions: SyntheticSessionData[] = []

  for (let d = 0; d < 182; d++) {
    const isHalfDay = d === 60 || d === 120
    const totalMin = isHalfDay ? 210 : 390
    const date = `2099-${String(Math.floor(d / 22) + 1).padStart(2, '0')}-${String((d % 22) + 1).padStart(2, '0')}`
    const hasPrevDay = prevDay !== null && d !== 90
    const dayPrev = hasPrevDay ? prevDay : null

    const dayDrift = d % 14 < 5 ? 0.0085 : d % 14 < 10 ? -0.0085 : 0.0005
    const openDrift = d % 14 < 5 ? 0.0018 : d % 14 < 10 ? -0.0018 : 0.0002
    const pmDrift = d % 3 === 0 ? 0.0022 : d % 3 === 1 ? -0.0022 : 0.0001

    const o0 = Array.from({ length: nSym }, () => 0)
    const c0 = Array.from({ length: nSym }, () => 0)
    const c1 = Array.from({ length: nSym }, () => 0)
    const v1 = Array.from({ length: nSym }, () => 0)
    const c29 = Array.from({ length: nSym }, () => 0)
    const v29 = Array.from({ length: nSym }, () => 0)
    const c150 = Array.from({ length: nSym }, (): number => Number.NaN)
    const c180 = Array.from({ length: nSym }, (): number => Number.NaN)
    const v180 = Array.from({ length: nSym }, (): number => Number.NaN)
    const closes0to29: number[][] = Array.from({ length: nSym }, () => Array.from({ length: 30 }, () => 0))

    for (let si = 0; si < nSym; si++) {
      const base = prices[si] ?? 120.0
      const sym = SYNTHETIC_SYMBOLS[si]?.symbol ?? ''
      const u0 = nextRng() - 0.5
      let cur = roundHalfToEven(base * (1.0 + 0.003 * u0), 2)
      o0[si] = cur
      const row = closes0to29[si]!
      for (let m = 0; m < 30; m++) {
        const u = nextRng() - 0.5
        const step = (m <= 1 ? openDrift : dayDrift * 0.02) + 0.004 * u
        const c = roundHalfToEven(Math.max(5.0, cur * (1.0 + step)), 2)
        const v = 50_000 + Math.trunc(nextRng() * 200_000) + (sym === 'QQQ' ? 800_000 : 0)
        row[m] = c
        if (m === 0) c0[si] = c
        if (m === 1) {
          c1[si] = c
          v1[si] = v
        }
        if (m === 29) {
          c29[si] = c
          v29[si] = v
        }
        cur = c
      }
      if (totalMin > 185) {
        const u150 = nextRng() - 0.5
        const valC150 = roundHalfToEven(Math.max(5.0, cur * (1.0 + 0.004 * u150)), 2)
        c150[si] = valC150
        const u180 = nextRng() - 0.5
        const valC180 = roundHalfToEven(Math.max(5.0, valC150 * (1.0 + pmDrift + 0.001 * u180)), 2)
        c180[si] = valC180
        v180[si] = 90_000 + (sym === 'QQQ' ? 900_000 : 0)
        cur = valC180
      }
      prices[si] = roundHalfToEven(Math.max(5.0, base * (1.0 + dayDrift + 0.012 * (nextRng() - 0.5))), 2)
    }

    const closesEnd = [...prices]
    const rangesEnd = Array.from({ length: nSym }, () => roundHalfToEven(140.0 + 260.0 * nextRng(), 2))
    const volsEnd = Array.from(
      { length: nSym },
      (_, i) =>
        1_000_000 + Math.trunc(nextRng() * 2_000_000) + (SYNTHETIC_SYMBOLS[i]?.symbol === 'QQQ' ? 50_000_000 : 0),
    )

    sessions.push({
      sessionIdx: d,
      date,
      totalMin,
      hasPrevDay,
      prevDay: dayPrev,
      o0,
      c0,
      c1,
      v1,
      c29,
      v29,
      c150,
      c180,
      v180,
      closes0to29,
      sessionEnd: { closes: closesEnd, rangeBps: rangesEnd, volumes: volsEnd },
    })
    prevDay = { close: closesEnd, rangeBps: rangesEnd }
  }
  return sessions
}

const buildSyntheticBar = (
  s: SyntheticSessionData,
  m: number,
  positions: readonly XenonOpenPosition[],
  allValid: readonly boolean[],
): XenonBarInput => {
  if (m === 0) return { totalMinutes: s.totalMin, positions, o0: s.o0, c0: s.c0, val0: allValid }
  if (m === 1)
    return { totalMinutes: s.totalMin, positions, o0: s.o0, cm: s.c1, vm: s.v1, val0: allValid, valM: allValid }
  if (m === 29) {
    return {
      totalMinutes: s.totalMin,
      positions,
      o0: s.o0,
      cm: s.c29,
      vm: s.v29,
      closes0to29: s.closes0to29,
      val0: allValid,
      valM: allValid,
    }
  }
  if (m === 180) {
    return {
      totalMinutes: s.totalMin,
      positions,
      cm: s.c180,
      vm: s.v180,
      c150: s.c150,
      valM: allValid,
      val150: allValid,
    }
  }
  return { totalMinutes: s.totalMin, positions }
}

const buildGoldenBarInput = (step: GoldenStep, sp: GoldenStepPanel | undefined): XenonBarInput => ({
  totalMinutes: step.totalMinutes,
  positions: step.positions,
  ...(sp?.o0 !== undefined ? { o0: sp.o0 } : {}),
  ...(sp?.c0 !== undefined ? { c0: sp.c0 } : {}),
  ...(sp?.cm !== undefined ? { cm: sp.cm } : {}),
  ...(sp?.vm !== undefined ? { vm: sp.vm } : {}),
  ...(sp?.c150 !== undefined ? { c150: sp.c150 } : {}),
  ...(sp?.closes0to29 !== undefined ? { closes0to29: sp.closes0to29 } : {}),
  ...(sp?.val0 !== undefined ? { val0: sp.val0 } : {}),
  ...(sp?.valM !== undefined ? { valM: sp.valM } : {}),
  ...(sp?.val150 !== undefined ? { val150: sp.val150 } : {}),
})

const SYNTHETIC_SESSIONS = generateSynthetic182Sessions()

describe('bayn.xenon-intraday-core-policy.v1 — Opt-In Isolation, PR #17497 Non-Collision & Frozen Policy', () => {
  test('leaves active Jev protocol untouched and never occupies bayn.jev.protocol.v56 (PR #17497)', () => {
    const active = Result.getOrThrow(loadActiveStrategyProtocol())
    expect(activeStrategyName).toBe('jev')
    expect(active.schemaVersion).toMatch(/^bayn\.jev\.protocol\.v\d+$/)
    expect(active.schemaVersion).not.toBe(xenonIntradayCoreSchemaVersion)
    expect(xenonIntradayCoreSchemaVersion).toBe('bayn.xenon-intraday-core-policy.v1')
    expect(xenonIntradayCoreSchemaVersion).not.toContain('v56')
  })

  test('pins immutable frozen policies, hashes by content (not key order), and separates v2d vs v2c', () => {
    const v2d = Result.getOrThrow(makeXenonIntradayCorePolicy('v2d_2phase'))
    const v2c = Result.getOrThrow(makeXenonIntradayCorePolicy('v2c_prenoon'))
    const reordered = Result.getOrThrow(
      decodeXenonIntradayCorePolicy(Object.fromEntries(Object.entries(defaultXenonIntradayCorePolicy).reverse())),
    )
    const hashV2d = Result.getOrThrow(xenonIntradayCorePolicyHash(v2d))
    const hashV2c = Result.getOrThrow(xenonIntradayCorePolicyHash(v2c))
    const idV2d = Result.getOrThrow(xenonIntradayCoreIdentity(v2d))
    const idV2c = Result.getOrThrow(xenonIntradayCoreIdentity(v2c))

    expect(Result.getOrThrow(xenonIntradayCorePolicyHash(reordered))).toBe(hashV2d)
    expect(hashV2d).not.toBe(hashV2c)
    expect(idV2d.protocolHash).not.toBe(idV2c.protocolHash)
    expect(Object.isFrozen(v2d)).toBe(true)
    expect(Object.isFrozen(v2d.candidateSymbols)).toBe(true)
    expect(v2d.candidateSymbols.includes('SPY')).toBe(false)
    expect(v2d.breakevenRatchet).toBeNull()
    expect(v2d.enforceTargetWeightCap).toBe(true)
    expect(v2d.ignoreDisplayedBidSize).toBe(true)
    expect(v2d.enforceShortBidDepth).toBe(false)
    expect(v2d.perCycleLimit).toBe(4)
    expect(v2d.maximumEntryLimitSlippageBps).toBe(10)
    expect(v2d.maximumEntryQuoteDriftBps).toBe(10)
    expect(v2d.maximumEntryOffsetBps).toBe(10)
    expect(v2d.enableP2Mid).toBe(true)
    expect(v2c.enableP2Mid).toBe(false)
    expect(v2c).toEqual(prenoonXenonIntradayCorePolicy)
  })

  test('rejects invalid or mismatched variant policy documents at the boundary', () => {
    for (const patch of [
      { variant: 'v2d_2phase', enableP2Mid: false },
      { variant: 'v2c_prenoon', enableP2Mid: true },
      { variant: 'v2c_prenoon', maximumHoldingMinutes: 149 },
      { breakevenRatchet: { triggerBps: 20 } },
      { enforceTargetWeightCap: false },
      { candidateSymbols: [...defaultXenonIntradayCorePolicy.candidateSymbols, 'SPY'] },
      { maximumEntryOffsetBps: 5 },
    ]) {
      const decoded = decodeXenonIntradayCorePolicy({ ...defaultXenonIntradayCorePolicy, ...patch })
      expect(Result.isFailure(decoded)).toBe(true)
    }
  })

  test('roundHalfToEven matches CPython exact IEEE-754 binary64 rounding (positive, zero, and negative precision)', () => {
    // Exact binary ties round half-to-even
    expect(roundHalfToEven(2.5, 0)).toBe(2)
    expect(roundHalfToEven(3.5, 0)).toBe(4)
    expect(roundHalfToEven(-2.5, 0)).toBe(-2)
    expect(roundHalfToEven(-3.5, 0)).toBe(-4)
    // Negative decimal precision matches Python round(x, -1)
    expect(roundHalfToEven(15, -1)).toBe(20)
    expect(roundHalfToEven(25, -1)).toBe(20)
    expect(roundHalfToEven(-15, -1)).toBe(-20)
    expect(() => roundHalfToEven(1.23, 1.5)).toThrow(RangeError)
    // IEEE-754 products slightly above decimal .5 must round UP just like Python round(x, 4)
    expect(roundHalfToEven(219.845 * (1.0 - 300 * 1e-4), 4)).toBe(213.2497)
    expect(roundHalfToEven(98.985 * (1.0 - 300 * 1e-4), 4)).toBe(96.0155)
  })

  test('protective bracket geometry enforces >=15bp stop floor, <=10bp post-quantization entry cap, default null TP, and LONG/SHORT ordering', () => {
    expect(
      planXenonProtectiveBracket({
        symbol: 'NVDA',
        side: 'LONG',
        refPriceMicros: usdToMicros(125.43),
        stopBps: 14,
        stopLimitSlippageBps: 20,
        entryLimitSlippageBps: 10,
      }),
    ).toBeNull()

    // Edge price $100.01 at 10bp must quantize inward so effective offset stays <= 10.0 bp (never $100.12 = 10.999 bp)
    const longEdge = planXenonProtectiveBracket({
      symbol: 'NVDA',
      side: 'LONG',
      refPriceMicros: usdToMicros(100.01),
      stopBps: 150,
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: 10,
    })
    expect(longEdge).not.toBeNull()
    expect(longEdge!.entryLimitPriceMicros).toBe(usdToMicros(100.11))
    expect(longEdge!.safetyTakeProfitPriceMicros).toBeNull()
    const longEffBps =
      (Number(longEdge!.entryLimitPriceMicros - usdToMicros(100.01)) / Number(usdToMicros(100.01))) * 10_000
    expect(longEffBps).toBeGreaterThan(0)
    expect(longEffBps).toBeLessThanOrEqual(10.0)
    expect(longEdge!.stopLimitPriceMicros < longEdge!.stopPriceMicros).toBe(true)
    expect(longEdge!.stopPriceMicros < longEdge!.entryLimitPriceMicros).toBe(true)
    expect(longEdge!.stopPriceMicros % 10_000n).toBe(0n)

    const shortEdge = planXenonProtectiveBracket({
      symbol: 'QQQ',
      side: 'SHORT',
      refPriceMicros: usdToMicros(100.01),
      stopBps: 300,
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: 10,
    })
    expect(shortEdge).not.toBeNull()
    expect(shortEdge!.entryLimitPriceMicros).toBe(usdToMicros(99.91))
    expect(shortEdge!.safetyTakeProfitPriceMicros).toBeNull()
    const shortEffBps =
      (Number(usdToMicros(100.01) - shortEdge!.entryLimitPriceMicros) / Number(usdToMicros(100.01))) * 10_000
    expect(shortEffBps).toBeGreaterThan(0)
    expect(shortEffBps).toBeLessThanOrEqual(10.0)
    expect(shortEdge!.entryLimitPriceMicros < shortEdge!.stopPriceMicros).toBe(true)
    expect(shortEdge!.stopPriceMicros < shortEdge!.stopLimitPriceMicros).toBe(true)
    expect(shortEdge!.stopLimitPriceMicros % 10_000n).toBe(0n)

    // Explicit optional safetyTakeProfitBps computes an ordered TP cap when requested
    const longWithTp = planXenonProtectiveBracket({
      symbol: 'NVDA',
      side: 'LONG',
      refPriceMicros: usdToMicros(125.43),
      stopBps: 150,
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: 10,
      safetyTakeProfitBps: 1000,
    })
    expect(longWithTp).not.toBeNull()
    expect(longWithTp!.safetyTakeProfitPriceMicros).not.toBeNull()
    expect(longWithTp!.entryLimitPriceMicros < longWithTp!.safetyTakeProfitPriceMicros!).toBe(true)
  })
})

describe('bayn.xenon-intraday-core-policy.v1 — Authentic 182-Session Golden Parity (Apr 1 - Dec 18, 2026 Research Archive)', () => {
  const configuredGoldenPath = process.env['XENON_GOLDEN_182D_PATH']?.trim()
  const hasConfiguredGoldenPath = configuredGoldenPath !== undefined && configuredGoldenPath.length > 0

  test('pins private archive URI/SHA-256 receipts and fails closed on missing file or wrong digest', () => {
    expect(AUTHENTIC_182D_GOLDEN_ARCHIVE_URI).toContain(AUTHENTIC_182D_GOLDEN_ARCHIVE_SHA256)
    expect(AUTHENTIC_182D_GOLDEN_RECEIPTS.v2d_2phase.orderStreamSha256.length).toBe(64)
    expect(AUTHENTIC_182D_GOLDEN_RECEIPTS.v2c_prenoon.orderStreamSha256.length).toBe(64)

    expect(() => loadVerifiedAuthenticGoldenArchive('/nonexistent/xenon-golden-182d.json.gz')).toThrow(/does not exist/)

    const dir = mkdtempSync(join(tmpdir(), 'xenon-golden-failclosed-'))
    try {
      const badFile = join(dir, 'wrong-digest.json.gz')
      writeFileSync(badFile, 'not-the-real-archive')
      expect(() => loadVerifiedAuthenticGoldenArchive(badFile)).toThrow(/SHA-256 mismatch/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const runAuthenticGoldenTest = hasConfiguredGoldenPath ? test : test.skip

  runAuthenticGoldenTest(
    'replays all 910 recorded decision-minute callbacks across 182 authentic Apr-Dec 2026 research sessions (v2d + v2c)',
    () => {
      // Fails closed if configured path is missing or does not match AUTHENTIC_182D_GOLDEN_ARCHIVE_SHA256
      const golden = loadVerifiedAuthenticGoldenArchive(configuredGoldenPath!)
      expect(golden.nSessions).toBe(182)

      for (const variant of ['v2d_2phase', 'v2c_prenoon'] as const) {
        const policy = Result.getOrThrow(makeXenonIntradayCorePolicy(variant))
        const planner = new XenonIntradayCorePlanner(policy)
        const expectedPreset = golden.presets[variant]
        const receipt = AUTHENTIC_182D_GOLDEN_RECEIPTS[variant]
        expect(expectedPreset.sourceRunId).toBe(receipt.sourceRunId)
        expect(expectedPreset.sourceStrategySha256).toBe(receipt.sourceStrategySha256)
        expect(expectedPreset.days.length).toBe(182)

        const canonicalOrders: (string | number | null)[][] = []
        let enterCount = 0
        let exitCount = 0

        for (let di = 0; di < golden.panels.length; di++) {
          const panel = golden.panels[di]!
          const expDay = expectedPreset.days[di]!
          expect(expDay.date).toBe(panel.date)

          planner.onSessionStart({
            date: panel.date,
            equityUsd: panel.equityUsd,
            totalMinutes: panel.totalMinutes,
            flattenBeforeCloseMinutes: panel.flattenBeforeCloseMinutes,
            symbols: golden.symbols,
            hasPrevDay: panel.hasPrevDay,
            prevDay: panel.prevDay,
          })

          for (const expStep of expDay.steps) {
            const sp = panel.stepPanels[String(expStep.m)]
            const actualOrders = planner.onBar(expStep.m, buildGoldenBarInput(expStep, sp))
            expect(actualOrders.length).toBe(expStep.orders.length)

            for (let oi = 0; oi < expStep.orders.length; oi++) {
              const act = actualOrders[oi]!
              const exp = expStep.orders[oi]!
              expect(act.action).toBe(exp.action)
              expect(act.symbol).toBe(exp.symbol)
              expect<string>(act.tag).toBe(exp.tag)
              if (act.action === 'ENTER') {
                enterCount += 1
                expect(exp.side).not.toBeNull()
                expect(exp.notionalUsd).not.toBeNull()
                expect(exp.stopPrice).not.toBeNull()
                expect(exp.maxHoldMinutes).not.toBeNull()
                expect(act.side).toBe(exp.side!)
                expect(act.notionalUsd).toBe(exp.notionalUsd!)
                expect(act.stopPrice).toBe(exp.stopPrice!)
                expect(act.maxHoldMinutes).toBe(exp.maxHoldMinutes!)
                expect(act.bracketMicros.stopDistanceBps).toBeGreaterThanOrEqual(15)
                canonicalOrders.push([
                  panel.date,
                  expStep.m,
                  'ENTER',
                  act.symbol,
                  act.side,
                  act.notionalUsd.toFixed(2),
                  act.stopPrice.toFixed(4),
                  act.maxHoldMinutes,
                  act.tag,
                ])
              } else {
                exitCount += 1
                canonicalOrders.push([panel.date, expStep.m, 'EXIT', act.symbol, null, null, null, null, act.tag])
              }
            }
          }
          planner.onSessionEnd(panel.sessionEnd)
        }

        expect(enterCount).toBe(receipt.enterOrders)
        expect(exitCount).toBe(receipt.exitOrders)
        expect(enterCount + exitCount).toBe(receipt.totalOrders)
        expect(sha256Utf8(JSON.stringify(canonicalOrders))).toBe(receipt.orderStreamSha256)
      }
    },
  )
})

describe('bayn.xenon-intraday-core-policy.v1 — SYNTHETIC 182-Session Multi-Regime CI Parity (PRNG xorshift32; Zero Market Data)', () => {
  for (const variant of ['v2d_2phase', 'v2c_prenoon'] as const) {
    test(`[SYNTHETIC] ${variant}: bit-identical order stream & tag counts vs frozen Python across 182 synthetic sessions`, () => {
      const policy = Result.getOrThrow(makeXenonIntradayCorePolicy(variant))
      const planner = new XenonIntradayCorePlanner(policy)
      const expected = SYNTHETIC_182D_EXPECTED[variant]
      const allValid = Array.from({ length: SYNTHETIC_SYMBOLS.length }, (): boolean => true)
      const symIdx = new Map(SYNTHETIC_SYMBOLS.map((m, i) => [m.symbol, i]))

      const allOrders: (string | number | null)[][] = []
      const tagCounts: Record<string, number> = {}

      for (const s of SYNTHETIC_SESSIONS) {
        planner.onSessionStart({
          date: s.date,
          equityUsd: 92_905.77,
          totalMinutes: s.totalMin,
          flattenBeforeCloseMinutes: 5,
          symbols: SYNTHETIC_SYMBOLS,
          hasPrevDay: s.hasPrevDay,
          prevDay: s.prevDay,
        })

        const positions = new Map<string, XenonOpenPosition>()
        const flattenMin = Math.max(1, s.totalMin - 5)
        const p2ExitM = Math.min(329, flattenMin - 5)
        const keyMins = s.totalMin > 210 ? [0, 1, 29, 180, p2ExitM] : [0, 1, 29]

        for (const m of keyMins) {
          if (m === 180) positions.clear()
          const orders = planner.onBar(m, buildSyntheticBar(s, m, [...positions.values()], allValid))
          for (const o of orders) {
            tagCounts[o.tag] = (tagCounts[o.tag] ?? 0) + 1
            if (o.action === 'EXIT') {
              allOrders.push([s.sessionIdx, m, 'EXIT', o.symbol, null, null, null, null, o.tag])
              positions.delete(o.symbol)
            } else {
              expect(o.bracketMicros.stopDistanceBps).toBeGreaterThanOrEqual(15)
              allOrders.push([
                s.sessionIdx,
                m,
                'ENTER',
                o.symbol,
                o.side,
                o.notionalUsd.toFixed(2),
                o.stopPrice.toFixed(4),
                o.maxHoldMinutes,
                o.tag,
              ])
              const si = symIdx.get(o.symbol)!
              const px = m === 1 ? s.c1[si]! : m === 29 ? s.c29[si]! : s.c180[si]!
              positions.set(o.symbol, {
                symbol: o.symbol,
                side: o.side,
                shares: roundHalfToEven(o.notionalUsd / px, 4),
                markPrice: px,
              })
            }
          }
        }
        planner.onSessionEnd(s.sessionEnd)
      }

      expect(allOrders.length).toBe(expected.orders)
      expect(Object.fromEntries(Object.entries(tagCounts).sort(([a], [b]) => a.localeCompare(b)))).toEqual(
        expected.tagCounts,
      )
      expect(sha256Utf8(JSON.stringify(allOrders))).toBe(expected.sha256)
    })
  }
})

describe('bayn.xenon-intraday-core-policy.v1 — Causality, Continuity, SPY Exclusion, LiveTOB & StrategyDefinition (Synthetic Panel)', () => {
  test('[SYNTHETIC] strict zero-lookahead: scrambling future bars (m+1..end) yields bit-identical decisions across 182 sessions', () => {
    const policy = Result.getOrThrow(makeXenonIntradayCorePolicy('v2d_2phase'))
    const basePlanner = new XenonIntradayCorePlanner(policy)
    const scrambledPlanner = new XenonIntradayCorePlanner(policy)
    const allValid = Array.from({ length: SYNTHETIC_SYMBOLS.length }, (): boolean => true)

    for (const s of SYNTHETIC_SESSIONS) {
      const startInput = {
        date: s.date,
        equityUsd: 92_905.77,
        totalMinutes: s.totalMin,
        flattenBeforeCloseMinutes: 5,
        symbols: SYNTHETIC_SYMBOLS,
        hasPrevDay: s.hasPrevDay,
        prevDay: s.prevDay,
      }
      basePlanner.onSessionStart(startInput)
      scrambledPlanner.onSessionStart(startInput)

      const keyMins = s.totalMin > 210 ? [0, 1, 29, 180, 329] : [0, 1, 29]
      for (const m of keyMins) {
        const cleanBar = buildSyntheticBar(s, m, [], allValid)
        const scrambledBar: XenonBarInput = {
          ...cleanBar,
          ...(m < 180 ? { c150: SYNTHETIC_SYMBOLS.map((_, i) => 9999.0 + i) } : {}),
          ...(m < 29
            ? { closes0to29: SYNTHETIC_SYMBOLS.map(() => Array.from({ length: 30 }, (): number => 7777.0)) }
            : {}),
        }
        expect(scrambledPlanner.onBar(m, scrambledBar)).toEqual(basePlanner.onBar(m, cleanBar))
      }

      basePlanner.onSessionEnd(s.sessionEnd)
      scrambledPlanner.onSessionEnd(s.sessionEnd)
    }
  })

  test('[SYNTHETIC] hasPrevDay=false resets multi-day history and suppresses stale F1 macro signals', () => {
    const policy = Result.getOrThrow(makeXenonIntradayCorePolicy('v2d_2phase'))
    const planner = new XenonIntradayCorePlanner(policy)
    const allValid = Array.from({ length: SYNTHETIC_SYMBOLS.length }, (): boolean => true)

    for (let di = 0; di < 10; di++) {
      const s = SYNTHETIC_SESSIONS[di]!
      planner.onSessionStart({
        date: s.date,
        equityUsd: 92_905.77,
        totalMinutes: s.totalMin,
        flattenBeforeCloseMinutes: 5,
        symbols: SYNTHETIC_SYMBOLS,
        hasPrevDay: s.hasPrevDay,
        prevDay: s.prevDay,
      })
      planner.onSessionEnd(s.sessionEnd)
    }

    const day10 = SYNTHETIC_SESSIONS[10]!
    planner.onSessionStart({
      date: day10.date,
      equityUsd: 92_905.77,
      totalMinutes: day10.totalMin,
      flattenBeforeCloseMinutes: 5,
      symbols: SYNTHETIC_SYMBOLS,
      hasPrevDay: false,
      prevDay: null,
    })
    expect(planner.exportHistory().histCloses.length).toBe(0)
    for (const m of [0, 1]) {
      const orders = planner.onBar(m, buildSyntheticBar(day10, m, [], allValid))
      for (const o of orders) {
        expect(o.tag.startsWith('F1_')).toBe(false)
      }
    }
  })

  test('[SYNTHETIC] non-candidate benchmark rows (SPY with candidateSymbol=false OR omitted) leave candidate order stream bit-identical', () => {
    const policy = Result.getOrThrow(makeXenonIntradayCorePolicy('v2d_2phase'))
    const basePlanner = new XenonIntradayCorePlanner(policy)
    const spyFlagFalsePlanner = new XenonIntradayCorePlanner(policy)
    const spyOmittedPlanner = new XenonIntradayCorePlanner(policy)
    const spyFlagFalse: XenonSymbolMeta = {
      symbol: 'SPY',
      cluster: 'BROAD_INDEX',
      baseHalfSpreadBps: 0.1,
      tobUsd: 500_000,
      candidateSymbol: false,
    }
    const spyFlagOmitted: XenonSymbolMeta = {
      symbol: 'SPY',
      cluster: 'BROAD_INDEX',
      baseHalfSpreadBps: 0.1,
      tobUsd: 500_000,
    }
    const allValidBase = Array.from({ length: SYNTHETIC_SYMBOLS.length }, (): boolean => true)
    const allValidWithSpy = Array.from({ length: SYNTHETIC_SYMBOLS.length + 1 }, (): boolean => true)

    let spyOrders = 0
    let totalComparedSteps = 0
    for (let di = 0; di < 60; di++) {
      const s = SYNTHETIC_SESSIONS[di]!
      basePlanner.onSessionStart({
        date: s.date,
        equityUsd: 92_905.77,
        totalMinutes: s.totalMin,
        flattenBeforeCloseMinutes: 5,
        symbols: SYNTHETIC_SYMBOLS,
        hasPrevDay: s.hasPrevDay,
        prevDay: s.prevDay,
      })
      const spyPrevDay =
        s.prevDay === null
          ? null
          : {
              close: s.prevDay.close === null ? null : [...s.prevDay.close, 600.0],
              rangeBps: s.prevDay.rangeBps === null ? null : [...s.prevDay.rangeBps, 85.0],
            }
      for (const [p, spyMeta] of [
        [spyFlagFalsePlanner, spyFlagFalse],
        [spyOmittedPlanner, spyFlagOmitted],
      ] as const) {
        p.onSessionStart({
          date: s.date,
          equityUsd: 92_905.77,
          totalMinutes: s.totalMin,
          flattenBeforeCloseMinutes: 5,
          symbols: [...SYNTHETIC_SYMBOLS, spyMeta],
          hasPrevDay: s.hasPrevDay,
          prevDay: spyPrevDay,
        })
      }
      for (const m of [0, 1, 29, 180]) {
        if (m === 180 && s.totalMin <= 210) continue
        const baseBar = buildSyntheticBar(s, m, [], allValidBase)
        const unrelatedSpyPos: readonly XenonOpenPosition[] = [
          { symbol: 'SPY', side: 'LONG', shares: 100, markPrice: 600.0 },
        ]
        const extBar: XenonBarInput = {
          totalMinutes: baseBar.totalMinutes,
          positions: unrelatedSpyPos,
          ...(baseBar.o0 !== undefined ? { o0: [...baseBar.o0, 600.0] } : {}),
          ...(baseBar.c0 !== undefined ? { c0: [...baseBar.c0, 650.0] } : {}),
          ...(baseBar.cm !== undefined ? { cm: [...baseBar.cm, 700.0] } : {}),
          ...(baseBar.vm !== undefined ? { vm: [...baseBar.vm, 50_000_000] } : {}),
          ...(baseBar.c150 !== undefined ? { c150: [...baseBar.c150, 599.5] } : {}),
          ...(baseBar.closes0to29 !== undefined
            ? { closes0to29: [...baseBar.closes0to29, Array.from({ length: 30 }, (): number => 600.5)] }
            : {}),
          ...(baseBar.val0 !== undefined ? { val0: allValidWithSpy } : {}),
          ...(baseBar.valM !== undefined ? { valM: allValidWithSpy } : {}),
          ...(baseBar.val150 !== undefined ? { val150: allValidWithSpy } : {}),
        }
        const expectedOrders = basePlanner.onBar(m, baseBar)
        const actualFalse = spyFlagFalsePlanner.onBar(m, extBar)
        const actualOmitted = spyOmittedPlanner.onBar(m, extBar)
        expect(actualFalse).toEqual(expectedOrders)
        expect(actualOmitted).toEqual(expectedOrders)
        totalComparedSteps += 1
        for (const o of [...actualFalse, ...actualOmitted]) {
          if (o.symbol === 'SPY') spyOrders += 1
        }
      }
      if (s.totalMin > 210) {
        const spyExitCheck = spyFlagFalsePlanner.onBar(329, {
          totalMinutes: s.totalMin,
          positions: [{ symbol: 'SPY', side: 'LONG', shares: 100, markPrice: 600.0 }],
        })
        expect(spyExitCheck).toEqual([])
      }
      basePlanner.onSessionEnd(s.sessionEnd)
      for (const p of [spyFlagFalsePlanner, spyOmittedPlanner] as const) {
        p.onSessionEnd({
          closes: [...s.sessionEnd.closes, 705.0],
          rangeBps: [...s.sessionEnd.rangeBps, 950.0],
          volumes: [...s.sessionEnd.volumes, 80_000_000],
        })
      }
    }
    expect(spyOrders).toBe(0)
    expect(totalComparedSteps).toBeGreaterThan(200)
  })

  test('[SYNTHETIC] adverse spread/depth stress profile keeps active trading across clusters with zero AMD orders', () => {
    // Explicitly synthetic stress parameters (not empirical quote data): AMD spread 3.5bp exceeds 2.05bp F3 cap
    const syntheticStressTob: Readonly<Record<string, readonly [number, number]>> = {
      NVDA: [0.6, 20_000],
      SMH: [0.7, 20_000],
      INTC: [1.1, 18_000],
      AVGO: [1.4, 15_000],
      AMD: [3.5, 20_000],
      MU: [1.9, 15_000],
      MRVL: [2.0, 12_000],
      COHR: [3.0, 12_000],
      AAPL: [0.4, 25_000],
      AMZN: [0.5, 25_000],
      GOOGL: [0.6, 22_000],
      META: [1.4, 18_000],
      MSFT: [0.5, 20_000],
      NFLX: [1.2, 18_000],
      TSLA: [1.0, 16_000],
      QQQ: [0.25, 50_000],
      IWM: [0.45, 50_000],
    }
    const liveSymbols: XenonSymbolMeta[] = SYNTHETIC_SYMBOLS.map((meta) => {
      const rec = syntheticStressTob[meta.symbol]
      return rec === undefined ? meta : { ...meta, baseHalfSpreadBps: rec[0], tobUsd: rec[1] }
    })
    const policy = Result.getOrThrow(makeXenonIntradayCorePolicy('v2d_2phase'))
    const planner = new XenonIntradayCorePlanner(policy)
    const allValid = Array.from({ length: liveSymbols.length }, (): boolean => true)

    let entered = 0
    let amdOrders = 0
    for (const s of SYNTHETIC_SESSIONS) {
      planner.onSessionStart({
        date: s.date,
        equityUsd: 92_905.77,
        totalMinutes: s.totalMin,
        flattenBeforeCloseMinutes: 5,
        symbols: liveSymbols,
        hasPrevDay: s.hasPrevDay,
        prevDay: s.prevDay,
      })
      for (const m of [0, 1, 29, 180]) {
        if (m === 180 && s.totalMin <= 210) continue
        for (const o of planner.onBar(m, buildSyntheticBar(s, m, [], allValid))) {
          if (o.action === 'ENTER') entered += 1
          if (o.symbol === 'AMD') amdOrders += 1
        }
      }
      planner.onSessionEnd(s.sessionEnd)
    }
    expect(entered).toBeGreaterThan(1_000)
    expect(amdOrders).toBe(0)
  })

  test('eligibleCandidate and pinnedSymbols promote sector substitutes without altering rqBps benchmark math', () => {
    const policy = Result.getOrThrow(makeXenonIntradayCorePolicy('v2d_2phase'))
    const nSym = SYNTHETIC_SYMBOLS.length
    const allValid = Array.from({ length: nSym }, (): boolean => true)
    const closes150 = Array.from({ length: nSym }, () => 100.0)
    const closes180 = Array.from({ length: nSym }, () => 100.0)
    const vol180 = Array.from({ length: nSym }, () => 10_000)
    const qqqIdx = SYNTHETIC_SYMBOLS.findIndex((s) => s.symbol === 'QQQ')
    const iwmIdx = SYNTHETIC_SYMBOLS.findIndex((s) => s.symbol === 'IWM')
    // QQQ rallies +50bp while IWM is flat; QQQ MUST remain the benchmark for rqBps even when excluded as an order leg.
    closes180[qqqIdx] = 100.5
    closes180[iwmIdx] = 100.0

    const run = (eligibleCandidate?: (sym: string) => boolean, pinnedSymbols?: ReadonlySet<string>) => {
      const planner = new XenonIntradayCorePlanner(policy)
      planner.onSessionStart({
        date: '2026-12-29',
        equityUsd: 93_005.28,
        totalMinutes: 390,
        flattenBeforeCloseMinutes: 5,
        symbols: SYNTHETIC_SYMBOLS,
        hasPrevDay: false,
        prevDay: null,
      })
      const orders = planner.onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: closes180,
        vm: vol180,
        c150: closes150,
        valM: allValid,
        val150: allValid,
        ...(eligibleCandidate === undefined ? {} : { eligibleCandidate }),
        ...(pinnedSymbols === undefined ? {} : { pinnedSymbols }),
      })
      return { orders, rqBps: planner.exportSignalMetrics().rqBps }
    }

    const control = run()
    expect(control.rqBps).toBeCloseTo(50, 6)
    expect(control.orders.map((o) => o.symbol)).toEqual(['NVDA', 'INTC', 'QQQ'])

    const promoted = run((sym) => sym !== 'INTC' && sym !== 'QQQ')
    expect(promoted.rqBps).toBeCloseTo(50, 6)
    expect(promoted.orders.map((o) => o.symbol)).toEqual(['NVDA', 'SMH', 'IWM'])

    const pinned = run(undefined, new Set(['SMH', 'IWM']))
    expect(pinned.rqBps).toBeCloseTo(50, 6)
    expect(pinned.orders.map((o) => o.symbol)).toEqual(['NVDA', 'SMH', 'IWM'])

    // When all semis are excluded with no substitutes remaining, reserve their budget slots so the surviving ETF
    // matches legacy $24,000 sizing on $100,000 equity instead of expanding to $45,000 on matching batch identities.
    const noSemisPlanner = new XenonIntradayCorePlanner(policy)
    noSemisPlanner.onSessionStart({
      date: '2026-12-29',
      equityUsd: 100_000,
      totalMinutes: 390,
      flattenBeforeCloseMinutes: 5,
      symbols: SYNTHETIC_SYMBOLS,
      hasPrevDay: false,
      prevDay: null,
    })
    const noSemisOrders = noSemisPlanner.onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: closes180,
      vm: vol180,
      c150: closes150,
      valM: allValid,
      val150: allValid,
      eligibleCandidate: (sym) => sym === 'QQQ',
    })
    expect(noSemisOrders.map((o) => o.symbol)).toEqual(['QQQ'])
    const qqqOrder = noSemisOrders[0]!
    expect(qqqOrder.action === 'ENTER' ? qqqOrder.notionalUsd : 0).toBe(24_000)
  })

  test('riskMultiplier=3 triples riskBudgetBps and pre-funding notionals once across all 8 live v59 tags without mutating policy hashes or stop geometry', () => {
    const policy = Result.getOrThrow(makeXenonIntradayCorePolicy('v2d_2phase'))
    const baseIdentity = Result.getOrThrow(xenonIntradayCoreIdentity(policy))
    const baseLimits = resolveXenonEffectiveSizingLimits(policy, XENON_BASE_RISK_MULTIPLIER)
    const tripleLimits = resolveXenonEffectiveSizingLimits(policy, XENON_TRIPLE_RISK_MULTIPLIER)

    expect(baseLimits.riskBudgetBps).toBe(70)
    expect(tripleLimits.riskBudgetBps).toBe(210)
    expect(tripleLimits.f1EquityCapUsd).toBe(108_000)
    expect(tripleLimits.p2EquityCapUsd).toBe(108_000)
    expect(tripleLimits.f3EquityCapUsd).toBe(63_000)
    expect(tripleLimits.etfCapUsd).toBe(135_000)
    expect(tripleLimits.f1NetBudgetEquityFraction).toBeCloseTo(2.88, 12)
    expect(tripleLimits.f1GrossBudgetEquityFraction).toBeCloseTo(5.25, 12)
    expect(tripleLimits.f3W1bGrossBudgetEquityFraction).toBeCloseTo(5.25, 12)
    expect(tripleLimits.f3W1bNetBudgetEquityFraction).toBeCloseTo(2.85, 12)
    expect(tripleLimits.p2NetBudgetEquityFraction).toBeCloseTo(2.88, 12)
    // Immutable policy & identity remain untouched.
    expect(policy.riskBudgetBps).toBe(70)
    expect(policy.f1EquityCapUsd).toBe(36_000)
    expect(Result.getOrThrow(xenonIntradayCoreIdentity(policy))).toEqual(baseIdentity)

    // Exercise F1 (F1_MEGA_HEDGE, F1_DIR_SEMI, F1_DIR_ETF), F3 (F3_W1A_L, F3_W1A_S, F3_W1B_ETF),
    // and P2 (P2_MID_SEMI, P2_MID_ETF) on $93,005.28 equity (Paper Account #1 scale).
    const nSym = SYNTHETIC_SYMBOLS.length
    const allValid = Array.from({ length: nSym }, () => true)
    const equityUsd = 93_005.28

    const runMultiSession = (riskMultiplier: 1 | 3) => {
      const planner = new XenonIntradayCorePlanner(policy, { riskMultiplier })
      const byTag = new Map<string, { notionalUsd: number; stopPrice: number; stopDistanceBps: number }[]>()
      const record = (orders: ReturnType<XenonIntradayCorePlanner['onBar']>) => {
        for (const o of orders) {
          if (o.action !== 'ENTER') continue
          const list = byTag.get(o.tag) ?? []
          list.push({
            notionalUsd: o.notionalUsd,
            stopPrice: o.stopPrice,
            stopDistanceBps: o.bracketMicros.stopDistanceBps,
          })
          byTag.set(o.tag, list)
        }
      }

      // Build 5 trending history sessions for F1 (|mac| >= 12bp).
      for (let d = 0; d < 5; d++) {
        planner.onSessionStart({
          date: `2026-12-${String(14 + d).padStart(2, '0')}`,
          equityUsd,
          totalMinutes: 390,
          flattenBeforeCloseMinutes: 5,
          symbols: SYNTHETIC_SYMBOLS,
          hasPrevDay: d > 0,
          prevDay:
            d > 0
              ? {
                  close: Array.from({ length: nSym }, () => 100 + (d - 1)),
                  rangeBps: Array.from({ length: nSym }, () => 180),
                }
              : null,
        })
        planner.onSessionEnd({
          closes: Array.from({ length: nSym }, () => 100 + d),
          rangeBps: Array.from({ length: nSym }, () => 180),
          volumes: Array.from({ length: nSym }, () => 100_000),
        })
      }

      // Session A: F1 + P2_MID
      const o0 = Array.from({ length: nSym }, () => 100)
      const c1 = Array.from({ length: nSym }, () => 100.3)
      const v1 = Array.from({ length: nSym }, () => 10_000)
      planner.onSessionStart({
        date: '2026-12-21',
        equityUsd,
        totalMinutes: 390,
        flattenBeforeCloseMinutes: 5,
        symbols: SYNTHETIC_SYMBOLS,
        hasPrevDay: true,
        prevDay: { close: Array.from({ length: nSym }, () => 104), rangeBps: Array.from({ length: nSym }, () => 180) },
      })
      planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0: c1, val0: allValid })
      record(planner.onBar(1, { totalMinutes: 390, positions: [], o0, cm: c1, vm: v1, val0: allValid, valM: allValid }))
      const c150 = Array.from({ length: nSym }, () => 100)
      const c180 = Array.from({ length: nSym }, () => 100.4)
      record(
        planner.onBar(180, {
          totalMinutes: 390,
          positions: [],
          cm: c180,
          vm: v1,
          c150,
          valM: allValid,
          val150: allValid,
        }),
      )

      // Session B: Flat macro -> F3_W1A + F3_W1B
      const flatPlanner = new XenonIntradayCorePlanner(policy, { riskMultiplier })
      for (let d = 0; d < 5; d++) {
        flatPlanner.onSessionStart({
          date: `2026-12-${String(14 + d).padStart(2, '0')}`,
          equityUsd,
          totalMinutes: 390,
          flattenBeforeCloseMinutes: 5,
          symbols: SYNTHETIC_SYMBOLS,
          hasPrevDay: d > 0,
          prevDay:
            d > 0
              ? { close: Array.from({ length: nSym }, () => 100), rangeBps: Array.from({ length: nSym }, () => 180) }
              : null,
        })
        flatPlanner.onSessionEnd({
          closes: Array.from({ length: nSym }, () => 100),
          rangeBps: Array.from({ length: nSym }, () => 180),
          volumes: Array.from({ length: nSym }, () => 100_000),
        })
      }
      flatPlanner.onSessionStart({
        date: '2026-12-22',
        equityUsd,
        totalMinutes: 390,
        flattenBeforeCloseMinutes: 5,
        symbols: SYNTHETIC_SYMBOLS,
        hasPrevDay: true,
        prevDay: { close: Array.from({ length: nSym }, () => 100), rangeBps: Array.from({ length: nSym }, () => 180) },
      })
      const c0Spread = Array.from({ length: nSym }, (_, i) => 100 + (i - 8) * 0.25)
      flatPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0: c0Spread, val0: allValid })
      const w1aOrders = flatPlanner.onBar(1, {
        totalMinutes: 390,
        positions: [],
        o0,
        cm: c0Spread,
        vm: v1,
        val0: allValid,
        valM: allValid,
      })
      record(w1aOrders)
      const closes0to29 = Array.from({ length: nSym }, (_, i) =>
        Array.from({ length: 30 }, (_, t) => (c0Spread[i] ?? 100) + t * 0.01),
      )
      const w1aPositions: XenonOpenPosition[] = w1aOrders
        .filter((o) => o.action === 'ENTER')
        .map((o) => ({ symbol: o.symbol, side: o.side, shares: Math.floor(o.notionalUsd / 100), markPrice: 100 }))
      record(
        flatPlanner.onBar(29, {
          totalMinutes: 390,
          positions: w1aPositions,
          o0,
          closes0to29,
          vm: v1,
          val0: allValid,
          valM: allValid,
        }),
      )
      return byTag
    }

    const base = runMultiSession(1)
    const triple = runMultiSession(3)
    const expectedTags = [
      'F1_MEGA_HEDGE',
      'F1_DIR_SEMI',
      'F1_DIR_ETF',
      'F3_W1A_L',
      'F3_W1A_S',
      'F3_W1B_ETF',
      'P2_MID_SEMI',
      'P2_MID_ETF',
    ] as const
    for (const tag of expectedTags) {
      const bList = base.get(tag)
      const tList = triple.get(tag)
      expect(bList?.length).toBeGreaterThan(0)
      expect(tList?.length).toBe(bList!.length)
      for (let i = 0; i < bList!.length; i++) {
        const b = bList![i]!
        const t = tList![i]!
        // Exact 3x scaling ONCE (never 9x), rounded to cents.
        expect(t.notionalUsd).toBeCloseTo(b.notionalUsd * 3, 1)
        expect(t.notionalUsd).toBeLessThan(b.notionalUsd * 3.01)
        // Stop geometry is preserved identically.
        expect(t.stopPrice).toBe(b.stopPrice)
        expect(t.stopDistanceBps).toBe(b.stopDistanceBps)
      }
    }
  })
})
