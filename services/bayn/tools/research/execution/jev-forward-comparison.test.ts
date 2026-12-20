import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Result } from 'effect'

import { sha256 } from '@/src/hash'
import { replayJevDownside } from '@/tools/research/execution/jev-downside-replay'
import {
  FORWARD_EVIDENCE_SCHEMA,
  FORWARD_REPORT_SCHEMA,
  FORWARD_RULES_SCHEMA,
  type ForwardComparisonErrorCode,
  compareJevForward,
  compareJevForwardResult,
  compiledJevForwardIdentities,
} from '@/tools/research/execution/jev-forward-comparison'

const V49 = compiledJevForwardIdentities.JEV_V49
const V50 = compiledJevForwardIdentities.JEV_V50
const ACCOUNT = 'c0111180-21b2-4d7e-aef0-48e7abb9ad6d'
const EQUITY = 100_000_000_000

const makeRules = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: FORWARD_RULES_SCHEMA,
  ruleSetId: 'jev-v49-to-v50-single-account',
  declaredAt: '2026-12-20T00:00:00Z',
  minSessions: 2,
  stressBpsPerSide: [1, 2],
  ...overrides,
})

interface SpecTrip {
  readonly session: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly shares: number
  readonly entryPrice: number
  readonly exitPrice: number
  readonly stopOffset: number
  readonly decided: string
  readonly openedAt: string
  readonly activeAt?: string
  readonly closedAt: string
  readonly closes: string
}

const buildArm = (cohort: 'JEV_V49' | 'JEV_V50', specs: readonly SpecTrip[], feesBySession: Record<string, number>) => {
  const id = compiledJevForwardIdentities[cohort]
  const tapeTrips = specs.map((t) => {
    const entryMicros = Math.round(t.entryPrice * t.shares * 1_000_000)
    const exitMicros = Math.round(t.exitPrice * t.shares * 1_000_000)
    const stopPrice = t.side === 'LONG' ? t.entryPrice - t.stopOffset : t.entryPrice + t.stopOffset
    const stopLimitPrice = t.side === 'LONG' ? stopPrice - 0.25 : stopPrice + 0.25
    return {
      symbol: t.symbol,
      side: t.side,
      shares: t.shares,
      entryMicros,
      exitMicros,
      stopMicros: Math.round(stopPrice * 1_000_000),
      stopLimitMicros: Math.round(stopLimitPrice * 1_000_000),
      openedAt: t.openedAt,
      activeAt: t.activeAt ?? t.openedAt,
      closedAt: t.closedAt,
    }
  })

  const dates = [...new Set([...specs.map((t) => t.session), ...Object.keys(feesBySession)])].sort()
  let runningEquity = EQUITY
  const sessions = dates.map((date) => {
    const dayTrips = tapeTrips.filter((_, idx) => specs[idx]!.session === date)
    const grossMicros = dayTrips.reduce((s, t) => s + (t.side === 'LONG' ? 1 : -1) * (t.exitMicros - t.entryMicros), 0)
    const feeMicros = feesBySession[date] ?? 0
    const netMicros = grossMicros - feeMicros
    const openingMicros = runningEquity
    const overnightCashMicros = openingMicros + netMicros
    runningEquity = overnightCashMicros
    return {
      date,
      openingMicros,
      grossMicros,
      netMicros,
      fullyReconciled: true,
      fills: dayTrips.length * 2,
      overnightCashMicros: overnightCashMicros as number | null,
    }
  })

  const totalFees = Object.values(feesBySession).reduce((a, b) => a + b, 0)
  const tape = {
    openingEquityMicros: EQUITY,
    feesMicros: totalFees,
    feed: 'sip' as const,
    trips: tapeTrips,
    bars: [],
  }
  const tapeSha256 = sha256(JSON.stringify(tape))
  const evidence = {
    schemaVersion: FORWARD_EVIDENCE_SCHEMA,
    source: {
      accountId: ACCOUNT,
      cohort,
      protocol: id.strategyProtocol,
      tapeSha256,
    },
    sessions,
    trips: specs.map((t) => ({
      session: t.session,
      symbol: t.symbol,
      side: t.side,
      openedAt: t.openedAt,
      decided: t.decided,
      closes: t.closes,
      protocol: id.strategyProtocol,
      shares: t.shares,
    })),
  }
  return { tape, tapeSha256, evidence }
}

const makeV49Week = () => {
  const specs: SpecTrip[] = [
    // Mon Dec 14: long +$30, short -$18.70
    {
      session: '2026-12-14',
      symbol: 'AAPL',
      side: 'LONG',
      shares: 1000,
      entryPrice: 200,
      exitPrice: 200.03,
      stopOffset: 0.4,
      decided: '2026-12-14T15:00:00Z',
      openedAt: '2026-12-14T15:00:05Z',
      closedAt: '2026-12-14T15:10:00Z',
      closes: '2026-12-14T21:00:00Z',
    },
    {
      session: '2026-12-14',
      symbol: 'NVDA',
      side: 'SHORT',
      shares: 100,
      entryPrice: 100,
      exitPrice: 100.187,
      stopOffset: 0.5,
      decided: '2026-12-14T16:00:00Z',
      openedAt: '2026-12-14T16:00:05Z',
      closedAt: '2026-12-14T16:10:00Z',
      closes: '2026-12-14T21:00:00Z',
    },
    // Tue Dec 15: long +$45, short -$20
    {
      session: '2026-12-15',
      symbol: 'MSFT',
      side: 'LONG',
      shares: 1000,
      entryPrice: 200,
      exitPrice: 200.045,
      stopOffset: 0.4,
      decided: '2026-12-15T15:00:00Z',
      openedAt: '2026-12-15T15:00:05Z',
      closedAt: '2026-12-15T15:10:00Z',
      closes: '2026-12-15T21:00:00Z',
    },
    {
      session: '2026-12-15',
      symbol: 'META',
      side: 'SHORT',
      shares: 100,
      entryPrice: 100,
      exitPrice: 100.2,
      stopOffset: 0.5,
      decided: '2026-12-15T16:00:00Z',
      openedAt: '2026-12-15T16:00:05Z',
      closedAt: '2026-12-15T16:10:00Z',
      closes: '2026-12-15T21:00:00Z',
    },
    // Wed Dec 16: long +$95, two shorts -$35
    {
      session: '2026-12-16',
      symbol: 'GOOGL',
      side: 'LONG',
      shares: 1000,
      entryPrice: 200,
      exitPrice: 200.095,
      stopOffset: 0.4,
      decided: '2026-12-16T15:00:00Z',
      openedAt: '2026-12-16T15:00:05Z',
      closedAt: '2026-12-16T15:10:00Z',
      closes: '2026-12-16T21:00:00Z',
    },
    {
      session: '2026-12-16',
      symbol: 'TSLA',
      side: 'SHORT',
      shares: 100,
      entryPrice: 100,
      exitPrice: 100.2,
      stopOffset: 0.5,
      decided: '2026-12-16T16:00:00Z',
      openedAt: '2026-12-16T16:00:05Z',
      closedAt: '2026-12-16T16:10:00Z',
      closes: '2026-12-16T21:00:00Z',
    },
    {
      session: '2026-12-16',
      symbol: 'AMZN',
      side: 'SHORT',
      shares: 100,
      entryPrice: 100,
      exitPrice: 100.15,
      stopOffset: 0.5,
      decided: '2026-12-16T17:00:00Z',
      openedAt: '2026-12-16T17:00:05Z',
      closedAt: '2026-12-16T17:10:00Z',
      closes: '2026-12-16T21:00:00Z',
    },
    // Thu Dec 17: long +$96, short -$15
    {
      session: '2026-12-17',
      symbol: 'INTC',
      side: 'LONG',
      shares: 1000,
      entryPrice: 200,
      exitPrice: 200.096,
      stopOffset: 0.4,
      decided: '2026-12-17T15:00:00Z',
      openedAt: '2026-12-17T15:00:05Z',
      closedAt: '2026-12-17T15:10:00Z',
      closes: '2026-12-17T21:00:00Z',
    },
    {
      session: '2026-12-17',
      symbol: 'NFLX',
      side: 'SHORT',
      shares: 100,
      entryPrice: 100,
      exitPrice: 100.15,
      stopOffset: 0.5,
      decided: '2026-12-17T16:00:00Z',
      openedAt: '2026-12-17T16:00:05Z',
      closedAt: '2026-12-17T16:10:00Z',
      closes: '2026-12-17T21:00:00Z',
    },
    // Fri Dec 18: long +$28, short -$20
    {
      session: '2026-12-18',
      symbol: 'AAPL',
      side: 'LONG',
      shares: 1000,
      entryPrice: 200,
      exitPrice: 200.028,
      stopOffset: 0.4,
      decided: '2026-12-18T15:00:00Z',
      openedAt: '2026-12-18T15:00:05Z',
      closedAt: '2026-12-18T15:10:00Z',
      closes: '2026-12-18T21:00:00Z',
    },
    {
      session: '2026-12-18',
      symbol: 'NVDA',
      side: 'SHORT',
      shares: 100,
      entryPrice: 100,
      exitPrice: 100.2,
      stopOffset: 0.5,
      decided: '2026-12-18T16:00:00Z',
      openedAt: '2026-12-18T16:00:05Z',
      closedAt: '2026-12-18T16:10:00Z',
      closes: '2026-12-18T21:00:00Z',
    },
  ]
  const fees = {
    '2026-12-14': 10_000_000,
    '2026-12-15': 10_000_000,
    '2026-12-16': 10_000_000,
    '2026-12-17': 10_000_000,
    '2026-12-18': 10_000_000,
  }
  return buildArm('JEV_V49', specs, fees)
}

const makeV50Forward = () =>
  buildArm(
    'JEV_V50',
    [
      // Mon Dec 21 regular close 21:00Z: early trade + exit-time trap (closed 25m before close) + dec-vs-openedAt trap
      {
        session: '2026-12-21',
        symbol: 'AAPL',
        side: 'LONG',
        shares: 400,
        entryPrice: 200,
        exitPrice: 200.25,
        stopOffset: 0.4,
        decided: '2026-12-21T19:50:00Z',
        openedAt: '2026-12-21T19:50:05Z',
        closedAt: '2026-12-21T20:35:00Z',
        closes: '2026-12-21T21:00:00Z',
      },
      // Tue Dec 22 regular close 21:00Z: decided 60m05s before close, filled 59m57s before close
      {
        session: '2026-12-22',
        symbol: 'MSFT',
        side: 'LONG',
        shares: 400,
        entryPrice: 200,
        exitPrice: 200.3,
        stopOffset: 0.4,
        decided: '2026-12-22T19:59:55Z',
        openedAt: '2026-12-22T20:00:03Z',
        closedAt: '2026-12-22T20:40:00Z',
        closes: '2026-12-22T21:00:00Z',
      },
      // Thu Dec 24 shortened early close 18:00Z: 50m before close (retained 45m, excluded 60m), exact 45m boundary, 40m before close
      {
        session: '2026-12-24',
        symbol: 'GOOGL',
        side: 'LONG',
        shares: 200,
        entryPrice: 100,
        exitPrice: 100.1,
        stopOffset: 0.4,
        decided: '2026-12-24T17:10:00Z',
        openedAt: '2026-12-24T17:10:05Z',
        closedAt: '2026-12-24T17:14:00Z',
        closes: '2026-12-24T18:00:00Z',
      },
      {
        session: '2026-12-24',
        symbol: 'NVDA',
        side: 'SHORT',
        shares: 100,
        entryPrice: 100,
        exitPrice: 100.1,
        stopOffset: 0.4,
        decided: '2026-12-24T17:15:00Z',
        openedAt: '2026-12-24T17:15:05Z',
        closedAt: '2026-12-24T17:19:00Z',
        closes: '2026-12-24T18:00:00Z',
      },
      {
        session: '2026-12-24',
        symbol: 'TSLA',
        side: 'SHORT',
        shares: 100,
        entryPrice: 100,
        exitPrice: 100.25,
        stopOffset: 0.4,
        decided: '2026-12-24T17:20:00Z',
        openedAt: '2026-12-24T17:20:05Z',
        closedAt: '2026-12-24T17:35:00Z',
        closes: '2026-12-24T18:00:00Z',
      },
    ],
    {
      '2026-12-21': 5_000_000,
      '2026-12-22': 5_000_000,
      '2026-12-24': 5_000_000,
    },
  )

const expectFail = (req: Parameters<typeof compareJevForwardResult>[0], code: ForwardComparisonErrorCode) => {
  const res = compareJevForwardResult(req)
  expect(Result.isFailure(res)).toBe(true)
  if (Result.isFailure(res)) expect(res.failure.code).toBe(code)
}

test('v49-only baseline uses compiled allowlist, matches replayJevDownside, flags Wed/Thu LOSO reversals, and reports insufficient v50', () => {
  const v49 = makeV49Week()
  const report = compareJevForward({ rules: makeRules(), v49 })
  expect(report.schemaVersion).toBe(FORWARD_REPORT_SCHEMA)
  expect(report.arms.v50).toBeNull()
  expect(report.comparison.status).toBe('INSUFFICIENT_V50_EVIDENCE')
  expect(report.comparison.v50MinusV49).toBeNull()

  const arm = report.arms.v49!
  expect(arm.identity.model).toBe('jev-1.14.0')
  expect(arm.identity.strategyProtocol).toBe(V49.strategyProtocol)
  expect(arm.observed.sides.short.trades).toBe(6)
  expect(arm.observed.sides.short.grossUsd).toBeCloseTo(-108.7, 6)
  expect(arm.observed.netUsd).toBeGreaterThan(0)
  expect(arm.observed.stressed1bpNetUsd).toBeLessThan(0)

  // Direct replayJevDownside parity.
  const direct = replayJevDownside(v49.tape)
  expect(arm.downsideReplay).toEqual(direct)
  expect(arm.observed.grossUsd).toBe(direct.observed.grossUsd)
  expect(arm.observed.netUsd).toBe(direct.observed.netUsd)
  expect(arm.observed.turnoverUsd).toBe(direct.observed.turnoverUsd)
  expect(arm.observed.stressed1bpNetUsd).toBe(direct.observed.stressedNetUsd)
  expect(arm.counterfactual.longOnly.netUsd).toBe(direct.longOnly.netUsd)
  expect(arm.counterfactual.longOnly.stressed1bpNetUsd).toBe(direct.longOnly.stressedNetUsd)
  expect(arm.counterfactual.reducedSize.netUsd).toBe(direct.capped.netUsd)
  expect(arm.counterfactual.reducedSize.stressed1bpNetUsd).toBe(direct.capped.stressedNetUsd)

  // Long-only stressed gain reverses if Wed or Thu is omitted.
  expect(arm.counterfactual.longOnly.stressed1bpNetUsd).toBeGreaterThan(0)
  expect(arm.counterfactual.longOnly.leaveOneDayOut.sessionsReversingStressed1bp).toEqual(['2026-12-16', '2026-12-17'])
  expect(arm.counterfactual.longOnly.leaveOneDayOut.worstOmittedDayStressed1bp?.omittedDate).toBe('2026-12-17')

  // Exact breakeven identity.
  const be = arm.observed.costBreakeven
  expect(be.grossBpsPerSide! - be.postedFeeDragBpsPerSide!).toBeCloseTo(be.extraCostBpsPerSide!, 8)
  expect(arm.observed.cashReconciliation).toMatchObject({ verifiedSessions: 5, totalSessions: 5, complete: true })

  // Missing overnightCashMicros stays null/incomplete (never substituted as 0).
  const nullCashEv = {
    ...v49.evidence,
    sessions: v49.evidence.sessions.map((s, i) => (i === 0 ? { ...s, overnightCashMicros: null } : s)),
  }
  const missingCashReport = compareJevForward({ rules: makeRules(), v49: { ...v49, evidence: nullCashEv } })
  expect(missingCashReport.arms.v49!.observed.cashReconciliation).toMatchObject({
    verifiedSessions: 4,
    totalSessions: 5,
    complete: false,
    totalCashDeltaUsd: null,
  })
})

test('sequential v49 -> v50 comparison and 45m/60m controls honor decided vs actual shortened close', () => {
  const v49 = makeV49Week()
  const v50 = makeV50Forward()
  const report = compareJevForward({ rules: makeRules(), v49, v50 })
  expect(report.comparison.status).toBe('COMPARED')
  expect(report.arms.v50!.identity.model).toBe('jev-1.16.0')
  expect(report.arms.v50!.identity.strategyProtocol).toBe(V50.strategyProtocol)
  expect(report.comparison.v50MinusV49!.meanDailyNetUsdDelta).toBeGreaterThan(0)

  // v50 45m excludes exact 17:15Z boundary + 17:20Z on shortened Dec 24 (18:00Z close); retains 17:10Z, exit-time trap, and dec-vs-openedAt.
  const c45 = report.arms.v50!.counterfactual.noNewEntry45m
  expect(c45.excludedTrades).toBe(2)
  expect(c45.excludedTripKeys.map((k) => k.symbol)).toEqual(['NVDA', 'TSLA'])
  expect(c45.excludedGrossUsd).toBeCloseTo(-35, 6)
  expect(c45.control.trades).toBe(3)
  expect(c45.control.netUsd).toBeCloseTo(225, 6) // +$240 gross - $15 all posted fees

  // v50 60m additionally excludes 17:10Z (50m before shortened 18:00Z close).
  const c60 = report.arms.v50!.counterfactual.noNewEntry60m
  expect(c60.excludedTrades).toBe(3)
  expect(c60.excludedTripKeys.map((k) => k.symbol)).toEqual(['GOOGL', 'NVDA', 'TSLA'])
  expect(c60.control.trades).toBe(2)
  expect(c60.control.netUsd).toBeCloseTo(205, 6) // +$220 gross - $15 all posted fees

  // v50-only mode works and reports insufficient v49 evidence.
  const v50Only = compareJevForward({ rules: makeRules(), v50 })
  expect(v50Only.arms.v49).toBeNull()
  expect(v50Only.comparison.status).toBe('INSUFFICIENT_V49_EVIDENCE')
  expect(v50Only.arms.v50!.counterfactual.longOnly.effectivenessDefined).toBe(true)

  // Single-session arm has null stdDev/se and null leaveOneDayOut.
  const oneDay = buildArm(
    'JEV_V50',
    [
      {
        session: '2026-12-21',
        symbol: 'NVDA',
        side: 'SHORT',
        shares: 100,
        entryPrice: 100,
        exitPrice: 99.8,
        stopOffset: 0.5,
        decided: '2026-12-21T15:00:00Z',
        openedAt: '2026-12-21T15:00:05Z',
        closedAt: '2026-12-21T15:10:00Z',
        closes: '2026-12-21T21:00:00Z',
      },
    ],
    { '2026-12-21': 1_000_000 },
  )
  const oneDayReport = compareJevForward({ rules: makeRules(), v50: oneDay })
  expect(oneDayReport.arms.v50!.observed.sessionDispersion.dailyNetStdDevUsd).toBeNull()
  expect(oneDayReport.arms.v50!.observed.concentration.leaveOneDayOut.rows).toBeNull()
  expect(oneDayReport.arms.v50!.counterfactual.longOnly.effectivenessDefined).toBe(false)
  expect(oneDayReport.arms.v50!.counterfactual.longOnly.extraCostBreakevenBpsPerSide).toBeNull()
})

test('rejects fake hashes, swapped/v51 protocols, cross-account, lookahead, duplicates, mismatches, and invented fills', () => {
  const v49 = makeV49Week()
  const v50 = makeV50Forward()
  const rules = makeRules()

  // Distinct fake hashes rejected (allowlist only).
  const fakeHash49 = '1'.repeat(64)
  const fakeHash50 = '3'.repeat(64)
  expectFail(
    {
      rules,
      v49: {
        ...v49,
        evidence: {
          ...v49.evidence,
          source: { ...v49.evidence.source, protocol: fakeHash49 },
          trips: v49.evidence.trips.map((t) => ({ ...t, protocol: fakeHash49 })),
        },
      },
      v50: {
        ...v50,
        evidence: {
          ...v50.evidence,
          source: { ...v50.evidence.source, protocol: fakeHash50 },
          trips: v50.evidence.trips.map((t) => ({ ...t, protocol: fakeHash50 })),
        },
      },
    },
    'UNSUPPORTED_PROTOCOL_MIXING',
  )
  // Swapped v49/v50 protocol hash rejected.
  expectFail(
    {
      rules,
      v49: {
        ...v49,
        evidence: { ...v49.evidence, source: { ...v49.evidence.source, protocol: V50.strategyProtocol } },
      },
    },
    'UNSUPPORTED_PROTOCOL_MIXING',
  )
  // Inactive PR #17381 wider-stop candidate hash rejected.
  const inactiveHash = '9f4431251e0c0bbec4701cc414197cc088c9c710f89b8ce50a6c563ad2bb2d28'
  expectFail(
    {
      rules,
      v50: { ...v50, evidence: { ...v50.evidence, source: { ...v50.evidence.source, protocol: inactiveHash } } },
    },
    'UNSUPPORTED_PROTOCOL_MIXING',
  )
  // Cross-account sequential cutover rejected.
  expectFail(
    {
      rules,
      v49,
      v50: { ...v50, evidence: { ...v50.evidence, source: { ...v50.evidence.source, accountId: 'other-account' } } },
    },
    'UNSUPPORTED_PROTOCOL_MIXING',
  )
  // Out-of-universe symbol rejected.
  expectFail(
    {
      rules,
      v50: {
        ...v50,
        tape: { ...v50.tape, trips: [{ ...v50.tape.trips[0]!, symbol: 'ZZZ' }, ...v50.tape.trips.slice(1)] },
        evidence: {
          ...v50.evidence,
          trips: [{ ...v50.evidence.trips[0]!, symbol: 'ZZZ' }, ...v50.evidence.trips.slice(1)],
        },
      },
    },
    'UNSUPPORTED_PROTOCOL_MIXING',
  )
  // Lookahead: declaredAt after v50 start; decided > openedAt; closedAt > closes; overlapping arms.
  expectFail({ rules: makeRules({ declaredAt: '2026-12-21T20:00:00Z' }), v49, v50 }, 'LOOKAHEAD_VIOLATION')
  expectFail(
    {
      rules,
      v50: {
        ...v50,
        evidence: {
          ...v50.evidence,
          trips: [{ ...v50.evidence.trips[0]!, decided: '2026-12-21T19:50:10Z' }, ...v50.evidence.trips.slice(1)],
        },
      },
    },
    'LOOKAHEAD_VIOLATION',
  )
  expectFail(
    {
      rules,
      v50: {
        ...v50,
        evidence: {
          ...v50.evidence,
          trips: [{ ...v50.evidence.trips[0]!, closes: '2026-12-21T20:30:00Z' }, ...v50.evidence.trips.slice(1)],
        },
      },
    },
    'LOOKAHEAD_VIOLATION',
  )
  // Duplicate session date.
  expectFail(
    {
      rules,
      v49: { ...v49, evidence: { ...v49.evidence, sessions: [...v49.evidence.sessions, v49.evidence.sessions[0]!] } },
    },
    'DUPLICATE_SESSION_DATE',
  )
  // Incomplete coverage: unreconciled, wrong tapeSha256, wrong fees, wrong gross, wrong overnightCash, wrong fills, missing trip, conflicting close.
  expectFail(
    {
      rules,
      v49: {
        ...v49,
        evidence: {
          ...v49.evidence,
          sessions: [{ ...v49.evidence.sessions[0]!, fullyReconciled: false }, ...v49.evidence.sessions.slice(1)],
        },
      },
    },
    'INCOMPLETE_COVERAGE',
  )
  expectFail({ rules, v49: { ...v49, tapeSha256: '0'.repeat(64) } }, 'INCOMPLETE_COVERAGE')
  expectFail(
    { rules, v49: { ...v49, tape: { ...v49.tape, feesMicros: v49.tape.feesMicros + 1 } } },
    'INCOMPLETE_COVERAGE',
  )
  expectFail(
    {
      rules,
      v49: {
        ...v49,
        evidence: {
          ...v49.evidence,
          sessions: [
            { ...v49.evidence.sessions[0]!, grossMicros: v49.evidence.sessions[0]!.grossMicros + 10 },
            ...v49.evidence.sessions.slice(1),
          ],
        },
      },
    },
    'INCOMPLETE_COVERAGE',
  )
  expectFail(
    {
      rules,
      v49: {
        ...v49,
        evidence: {
          ...v49.evidence,
          sessions: [{ ...v49.evidence.sessions[0]!, overnightCashMicros: 1 }, ...v49.evidence.sessions.slice(1)],
        },
      },
    },
    'INCOMPLETE_COVERAGE',
  )
  expectFail(
    {
      rules,
      v49: {
        ...v49,
        evidence: {
          ...v49.evidence,
          sessions: [{ ...v49.evidence.sessions[0]!, fills: 1 }, ...v49.evidence.sessions.slice(1)],
        },
      },
    },
    'INCOMPLETE_COVERAGE',
  )
  expectFail(
    { rules, v49: { ...v49, evidence: { ...v49.evidence, trips: v49.evidence.trips.slice(1) } } },
    'INCOMPLETE_COVERAGE',
  )
  expectFail(
    {
      rules,
      v50: {
        ...v50,
        evidence: {
          ...v50.evidence,
          trips: v50.evidence.trips.map((t, i) => (i === 4 ? { ...t, closes: '2026-12-24T21:00:00Z' } : t)),
        },
      },
    },
    'INCOMPLETE_COVERAGE',
  )
  // Invented fill (shares mismatch), invalid stop geometry, duplicate stress bps, excess property, no arms.
  expectFail(
    {
      rules,
      v49: {
        ...v49,
        evidence: {
          ...v49.evidence,
          trips: [{ ...v49.evidence.trips[0]!, shares: 999 }, ...v49.evidence.trips.slice(1)],
        },
      },
    },
    'INVENTED_FILL',
  )
  expectFail(
    {
      rules,
      v49: {
        ...v49,
        tape: { ...v49.tape, trips: [{ ...v49.tape.trips[0]!, stopMicros: 205_000_000 }, ...v49.tape.trips.slice(1)] },
      },
    },
    'ILL_DEFINED_EFFECTIVENESS',
  )
  expectFail({ rules: makeRules({ stressBpsPerSide: [1, 1] }), v49 }, 'ILL_DEFINED_EFFECTIVENESS')
  expectFail({ rules: { ...rules, extra: 1 }, v49 }, 'SCHEMA_ERROR')
  expectFail({ rules }, 'INCOMPLETE_COVERAGE')
})

test('CLI supports v49-only baseline, sequential v49+v50, --help, and tamper rejection', () => {
  const cli = join(import.meta.dir, 'jev-forward-comparison.ts')
  expect(Bun.spawnSync(['bun', cli, '--help']).exitCode).toBe(0)

  const dir = mkdtempSync(join(tmpdir(), 'jev-fwd-'))
  try {
    const rulesPath = join(dir, 'rules.json')
    const v49TapePath = join(dir, 'v49-tape.json')
    const v49EvPath = join(dir, 'v49-ev.json')
    const v50TapePath = join(dir, 'v50-tape.json')
    const v50EvPath = join(dir, 'v50-ev.json')
    const v49 = makeV49Week()
    const v50 = makeV50Forward()
    writeFileSync(rulesPath, JSON.stringify(makeRules()), 'utf8')
    writeFileSync(v49TapePath, JSON.stringify(v49.tape), 'utf8')
    writeFileSync(v49EvPath, JSON.stringify(v49.evidence), 'utf8')
    writeFileSync(v50TapePath, JSON.stringify(v50.tape), 'utf8')
    writeFileSync(v50EvPath, JSON.stringify(v50.evidence), 'utf8')

    const baseRun = Bun.spawnSync([
      'bun',
      cli,
      '--rules',
      rulesPath,
      '--v49-tape',
      v49TapePath,
      '--v49-evidence',
      v49EvPath,
    ])
    expect(baseRun.exitCode).toBe(0)
    const baseJson = JSON.parse(baseRun.stdout.toString('utf8')) as {
      v49TapeSha256: string
      comparison: { status: string }
    }
    expect(baseJson.v49TapeSha256).toBe(v49.tapeSha256)
    expect(baseJson.comparison.status).toBe('INSUFFICIENT_V50_EVIDENCE')

    const fullRun = Bun.spawnSync([
      'bun',
      cli,
      '--rules',
      rulesPath,
      '--v49-tape',
      v49TapePath,
      '--v49-evidence',
      v49EvPath,
      '--v50-tape',
      v50TapePath,
      '--v50-evidence',
      v50EvPath,
    ])
    expect(fullRun.exitCode).toBe(0)
    expect((JSON.parse(fullRun.stdout.toString('utf8')) as { comparison: { status: string } }).comparison.status).toBe(
      'COMPARED',
    )

    writeFileSync(v49TapePath, JSON.stringify({ ...v49.tape, feesMicros: v49.tape.feesMicros + 5 }), 'utf8')
    const badRun = Bun.spawnSync([
      'bun',
      cli,
      '--rules',
      rulesPath,
      '--v49-tape',
      v49TapePath,
      '--v49-evidence',
      v49EvPath,
    ])
    expect(badRun.exitCode).toBe(1)
    expect((JSON.parse(badRun.stderr.toString('utf8')) as { error: string }).error).toBe('INCOMPLETE_COVERAGE')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tracks per-session $500 and >$1,000 thresholds, inactivity dilution, downside drawdown, and comparison deltas', () => {
  // 6 sessions:
  // - Dec 21: +$500.00 net (exact >=$500 boundary), turnover $40,000 -> 1bp stress = $4.00 -> $496.00 (<$500)
  // - Dec 22: +$499.99 net (<$500 boundary)
  // - Dec 23: zero-trade settled inactive session ($0 net, 0 fills) — must dilute mean & rates
  // - Dec 24: +$1,000.00 net (exact >$1,000 excluded, >=$500 included), turnover $40,000 -> 1bp stress = $4.00 -> $996.00
  // - Dec 28: -$250.00 net (drawdown after cumulative peak $1,999.99 -> $1,749.99, DD = $250.00)
  // - Dec 29: +$1,050.00 net (>$1,000 included), turnover $40,000 -> 1bp stress = $4.00 -> $1,046.00 (>$1,000)
  const v50Targets = buildArm(
    'JEV_V50',
    [
      {
        session: '2026-12-21',
        symbol: 'AAPL',
        side: 'LONG',
        shares: 100,
        entryPrice: 197.5,
        exitPrice: 202.5,
        stopOffset: 1,
        decided: '2026-12-21T15:00:00Z',
        openedAt: '2026-12-21T15:00:05Z',
        closedAt: '2026-12-21T15:20:00Z',
        closes: '2026-12-21T21:00:00Z',
      },
      {
        session: '2026-12-22',
        symbol: 'MSFT',
        side: 'LONG',
        shares: 100,
        entryPrice: 197.5,
        exitPrice: 202.4999,
        stopOffset: 1,
        decided: '2026-12-22T15:00:00Z',
        openedAt: '2026-12-22T15:00:05Z',
        closedAt: '2026-12-22T15:20:00Z',
        closes: '2026-12-22T21:00:00Z',
      },
      {
        session: '2026-12-24',
        symbol: 'GOOGL',
        side: 'LONG',
        shares: 100,
        entryPrice: 195,
        exitPrice: 205,
        stopOffset: 1,
        decided: '2026-12-24T15:00:00Z',
        openedAt: '2026-12-24T15:00:05Z',
        closedAt: '2026-12-24T15:20:00Z',
        closes: '2026-12-24T18:00:00Z',
      },
      {
        session: '2026-12-28',
        symbol: 'NVDA',
        side: 'SHORT',
        shares: 100,
        entryPrice: 198.75,
        exitPrice: 201.25,
        stopOffset: 3,
        decided: '2026-12-28T15:00:00Z',
        openedAt: '2026-12-28T15:00:05Z',
        closedAt: '2026-12-28T15:20:00Z',
        closes: '2026-12-28T21:00:00Z',
      },
      {
        session: '2026-12-29',
        symbol: 'META',
        side: 'LONG',
        shares: 100,
        entryPrice: 194.75,
        exitPrice: 205.25,
        stopOffset: 1,
        decided: '2026-12-29T15:00:00Z',
        openedAt: '2026-12-29T15:00:05Z',
        closedAt: '2026-12-29T15:20:00Z',
        closes: '2026-12-29T21:00:00Z',
      },
    ],
    {
      '2026-12-21': 0,
      '2026-12-22': 0,
      '2026-12-23': 0,
      '2026-12-24': 0,
      '2026-12-28': 0,
      '2026-12-29': 0,
    },
  )

  const v49 = makeV49Week()
  const report = compareJevForward({ rules: makeRules(), v49, v50: v50Targets })
  const obs = report.arms.v50!.observed
  const targets = obs.sessionTargets

  expect(targets.acceptableThresholdUsd).toBe(500)
  expect(targets.stretchThresholdUsd).toBe(1000)
  expect(targets.sessionCoverage).toEqual({
    sessions: 6,
    activeSessions: 5,
    zeroTradeSessions: 1,
    activeSessionRate: 5 / 6,
  })

  // Zero-trade inactive day dilutes meanDailyNetUsd across all 6 sessions.
  const expectedTotalNet = 500 + 499.99 + 0 + 1000 - 250 + 1050
  expect(obs.netUsd).toBeCloseTo(expectedTotalNet, 6)
  expect(obs.meanDailyNetUsd).toBeCloseTo(expectedTotalNet / 6, 6)

  expect(targets.net).toEqual({
    sessions: 6,
    atOrAbove500Net: 3,
    atOrAbove500Rate: 3 / 6,
    above1000Net: 1,
    above1000Rate: 1 / 6,
  })
  expect(targets.stressed1bp).toEqual({
    sessions: 6,
    atOrAbove500Net: 2,
    atOrAbove500Rate: 2 / 6,
    above1000Net: 1,
    above1000Rate: 1 / 6,
  })
  expect(targets.byStress).toHaveLength(2)
  expect(targets.byStress[0]).toEqual({ bpsPerSide: 1, ...targets.stressed1bp })
  expect(targets.byStress[1]).toEqual({
    bpsPerSide: 2,
    sessions: 6,
    atOrAbove500Net: 2,
    atOrAbove500Rate: 2 / 6,
    above1000Net: 1,
    above1000Rate: 1 / 6,
  })
  expect(targets.downside.net).toEqual({
    bestSessionUsd: 1050,
    worstSessionUsd: -250,
    maxDrawdownUsd: 250,
  })
  // On Dec 28 turnover is $40,000 -> 1bp stress adds $4.00 loss -> -$254.00 worst session & DD.
  expect(targets.downside.stressed1bp).toEqual({
    bestSessionUsd: 1046,
    worstSessionUsd: -254,
    maxDrawdownUsd: 254,
  })

  // Counterfactual longOnly carries sessionTargets excluding the -$250 short session.
  const longTargets = report.arms.v50!.counterfactual.longOnly.sessionTargets
  expect(longTargets.sessionCoverage).toEqual({
    sessions: 6,
    activeSessions: 4,
    zeroTradeSessions: 2,
    activeSessionRate: 4 / 6,
  })
  expect(longTargets.net.atOrAbove500Net).toBe(3)
  expect(longTargets.net.above1000Net).toBe(1)
  expect(longTargets.downside.net.maxDrawdownUsd).toBe(0)

  // Sequential comparison delta exposes threshold-rate and downside changes vs v49.
  const delta = report.comparison.v50MinusV49!
  expect(delta.atOrAbove500Stressed1bpRateDelta).toBeCloseTo(2 / 6 - 0, 12)
  expect(delta.above1000Stressed1bpRateDelta).toBeCloseTo(1 / 6 - 0, 12)
  expect(delta.worstSessionStressed1bpUsdDelta).toBeCloseTo(
    targets.downside.stressed1bp.worstSessionUsd -
      report.arms.v49!.observed.sessionTargets.downside.stressed1bp.worstSessionUsd,
    6,
  )
  expect(delta.maxDrawdownStressed1bpUsdDelta).toBeCloseTo(
    targets.downside.stressed1bp.maxDrawdownUsd -
      report.arms.v49!.observed.sessionTargets.downside.stressed1bp.maxDrawdownUsd,
    6,
  )
})
