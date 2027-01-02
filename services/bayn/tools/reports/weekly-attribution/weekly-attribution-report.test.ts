import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Cause, Deferred, Effect, Exit, Fiber, FileSystem, Redacted, Result, Schema } from 'effect'

import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import { canonicalHashV1Result } from '@/src/hash'
import { candidateJevProtocolV60OrderFlowIdentity } from '@/src/jev/protocol'
import { strictParseOptions } from '@/src/schemas'
import { IntradayAlphaPhase } from '@/src/strategy/intraday-alpha/constants'
import { AuditInput, EntrySkipReason } from '@/tools/reports/live-profitability/evidence'
import { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { jevPrograms, morningV59, xenonV59Protocols } from '@/tools/reports/scorecard/jev-cohort'
import { buildScorecard, Gate } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { runWeeklyAttribution } from '@/tools/reports/weekly-attribution/bayn-weekly-attribution-report'
import { ScorecardReceipt } from '@/tools/reports/weekly-attribution/weekly-attribution-receipts'
import {
  AttributionStatus,
  buildWeeklyAttributionReport,
  buildWeeklyKnowledgeDelta,
  renderWeeklyAttributionJson,
  renderWeeklyAttributionMarkdown,
} from '@/tools/reports/weekly-attribution/weekly-attribution-report'

const intradayId = '11111111-1234-4234-8123-000000000001'
const sha = 'a'.repeat(64)
const commit = 'c'.repeat(40)
const secret = 'sk-proj-SYNTHETIC_private_key_123456'
const email = 'operator@example.test'
const dates = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'] as const
const at = (date: string, time: string) => `${date}T${time}:00.000Z`
const usdMicros = (usd: number) => String(Math.round(usd * 1_000_000))
const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

type Session = typeof AuditInput.fields.sessions.value.Type
const sessionWithGross = (date: Session['date'], grossMicros: number, slipBps: number): Session => {
  const entryPriceAtoms = 100_000_000_000 + Math.round(slipBps * 10_000_000)
  const exitPrice = Math.round(entryPriceAtoms / 1000) + grossMicros / 10
  const quantityAtoms = '10000000000'
  const order = {
    parentId: null,
    symbol: 'QQQ',
    type: OrderType.Limit,
    status: OrderStatus.Filled,
    quantityAtoms,
    stopMicros: null,
    protective: false,
  }
  const fill = { symbol: 'QQQ', quantityAtoms, feeMicros: '20000' }
  return {
    date,
    asOf: at(date, '21:35'),
    expectedSession: null,
    dayStartAt: at(date, '05:00'),
    calendar: { openAt: at(date, '14:30'), closeAt: at(date, '21:00') },
    openingEquityMicros: usdMicros(20_000),
    openingPositions: [],
    positionMarks: [],
    reconciliation: {
      at: at(date, '21:31'),
      positionsAt: at(date, '21:30'),
      exact: true,
      coversActivity: true,
      positionCount: 0,
      positions: [],
    },
    postedFeeDebitMicros: '60000',
    pendingFees: 0,
    missingFillEvents: 0,
    unverifiedDecisions: 0,
    market: { bars: [], quotes: [] },
    controller: [
      {
        id: 'healthy',
        at: at(date, '15:00'),
        noAdmissibleCut: false,
        closeMarketDataUnavailable: false,
        closeWindowExpired: false,
      },
    ],
    entries: [
      {
        id: secret,
        symbol: 'QQQ',
        side: OrderSide.Buy,
        sleeve: IntradayAlphaPhase.NoiseAreaTrend,
        quantityAtoms,
        signalMicros: '100000000',
        referenceMicros: '100000000',
        holdMinutes: 65,
      },
    ],
    orders: [
      {
        ...order,
        id: email,
        entryId: secret,
        side: OrderSide.Buy,
        openedAt: at(date, '15:00'),
        terminalAt: at(date, '15:01'),
        limitMicros: '101000000',
        exitReferenceMicros: null,
      },
      {
        ...order,
        id: 'exit-order',
        entryId: null,
        side: OrderSide.Sell,
        openedAt: at(date, '15:30'),
        terminalAt: at(date, '15:31'),
        limitMicros: String(exitPrice),
        exitReferenceMicros: String(exitPrice),
      },
    ],
    fills: [
      {
        ...fill,
        id: 'entry-fill',
        orderId: email,
        at: at(date, '15:01'),
        side: OrderSide.Buy,
        priceAtoms: String(entryPriceAtoms),
        realizedMicros: '0',
      },
      {
        ...fill,
        id: 'exit-fill',
        orderId: 'exit-order',
        at: at(date, '15:31'),
        side: OrderSide.Sell,
        priceAtoms: `${exitPrice}000`,
        realizedMicros: String(grossMicros),
      },
    ],
  }
}

const auditSession = (date: Session['date'], netUsd: number, slipBps: number) =>
  sessionWithGross(date, Math.round(netUsd * 1_000_000) + 100_000, slipBps)

const fixture = (count: number = dates.length, slipBps = 1) => {
  const audit = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: dates.slice(0, count).map((date, i) => auditSession(date, 20 * (i + 1), slipBps)),
  })
  return {
    audit,
    accountEvidence: {
      schemaVersion: 'bayn.weekly-attribution-evidence.v1',
      intraday: { accountId: intradayId, auditSha256: hash(audit) },
    },
  }
}

const jevAudit = (date: Session['date'], slipBps: number, sleeve: keyof typeof jevPrograms): Session => {
  const source = auditSession(date, 20, slipBps)
  const symbol = sleeve === 'JEV_V51' ? 'AAPL' : 'MU'
  return {
    ...source,
    entries: source.entries.map((entry) => ({
      ...entry,
      sleeve,
      symbol,
      holdMinutes: jevPrograms[sleeve].protocol.maximumHoldingMinutes,
    })),
    orders: source.orders.map((order) => ({ ...order, symbol })),
    fills: source.fills.map((fill) => ({ ...fill, symbol })),
  }
}

const rejects = (input: unknown, kind: string) => {
  const result = buildWeeklyAttributionReport(input)
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) expect(Redacted.value(result.failure.cause)).toMatchObject({ kind })
}

test('weekly attribution accepts the exact historical v59 daily receipt and rejects a substituted hash', () => {
  const source = jevAudit(dates[0], 0, 'JEV_V59')
  const audit = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: [{ ...source, entries: [], orders: [], fills: [] }],
  })
  const scorecard = Result.getOrThrow(
    buildScorecard(
      { intraday: [audit] },
      { intradayAccountId: intradayId, date: dates[0], strategyProtocol: morningV59.strategyProtocol },
    ),
  )
  const report = Result.getOrThrow(buildWeeklyAttributionReport({ audit, scorecard }))
  expect(report.accounts.intraday.slippage).toMatchObject({ cohort: 'JEV_V59', samples: 0 })
  const slippage = { ...scorecard.intraday.slippage, strategyProtocol: jevPrograms.JEV_V58.strategyProtocol }
  const wrong = { ...scorecard, intraday: { ...scorecard.intraday, slippage } }
  expect(Result.isFailure(buildWeeklyAttributionReport({ audit, scorecard: wrong }))).toBe(true)
})

test('weekly attribution isolates base and order-flow V60 hashes within one week and pools uniform order-flow V60', () => {
  const v60Hash = jevPrograms.JEV_V60.strategyProtocol
  const v60FlowHash = candidateJevProtocolV60OrderFlowIdentity.protocolHash
  const tradedV60Day = (
    date: Session['date'],
    protocolHash: string,
    grossUsd: number,
    postedCashUsd: number,
  ): Session => {
    const source = sessionWithGross(date, Math.round(grossUsd * 1_000_000), 1)
    return {
      ...source,
      strategyProtocolHashes: [protocolHash],
      postedFeeDebitMicros: usdMicros(postedCashUsd),
      entries: source.entries.map((entry) => ({
        ...entry,
        sleeve: 'JEV_V60',
        symbol: 'NVDA',
        holdMinutes: 119,
      })),
      orders: source.orders.map((order) => ({ ...order, symbol: 'NVDA' })),
      fills: source.fills.map((fill) => ({ ...fill, symbol: 'NVDA', feeMicros: '0' })),
    }
  }

  const baseDay = tradedV60Day('2026-12-29', v60Hash, 100, 1.5)
  const flowDay = tradedV60Day('2026-12-30', v60FlowHash, 250, 2.25)
  const cutoverAudit = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: [baseDay, flowDay],
  })
  const cutoverCard = Result.getOrThrow(buildScorecard({ intraday: [cutoverAudit] }))
  const cutoverReport = Result.getOrThrow(buildWeeklyAttributionReport({ audit: cutoverAudit, scorecard: cutoverCard }))
  expect(cutoverReport.accounts.intraday.netPnlMicros).toBeNull()
  expect(cutoverReport.accounts.intraday.tradedNotionalMicros).toBeNull()
  expect(cutoverReport.accounts.intraday.slippage).toMatchObject({ cohort: 'JEV_V60', samples: 0, meanBps: null })
  expect(cutoverReport.accounts.intraday.protocolCohorts).toHaveLength(2)
  expect(
    cutoverReport.accounts.intraday.protocolCohorts?.map((c) => [
      c.cohort,
      c.strategyProtocol,
      c.grossRealizedMicros,
      c.feesMicros,
      c.netRealizedMicros,
    ]),
  ).toEqual([
    ['JEV_V60', v60Hash, '100000000', '1500000', '98500000'],
    ['JEV_V60', v60FlowHash, '250000000', '2250000', '247750000'],
  ])

  const uniformAudit = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: [flowDay, tradedV60Day('2026-12-31', v60FlowHash, -50, 1.25)],
  })
  const uniformCard = Result.getOrThrow(buildScorecard({ intraday: [uniformAudit] }))
  const uniformReport = Result.getOrThrow(buildWeeklyAttributionReport({ audit: uniformAudit, scorecard: uniformCard }))
  expect(uniformReport.accounts.intraday.netPnlMicros).toBe('196500000')
  expect(uniformReport.accounts.intraday.slippage).toMatchObject({
    cohort: 'JEV_V60',
    strategyProtocol: v60FlowHash,
    samples: 2,
  })
  expect(uniformReport.accounts.intraday.protocolCohorts).toHaveLength(1)
})

test('weekly attribution isolates distinct v59 protocol hashes within one week without failing or pooling', () => {
  const [morningHash, rollingHash, vetoHash, currentHash] = xenonV59Protocols as [string, string, string, string]
  const zeroFillDay = (date: Session['date'], protocolHash: string): Session => ({
    ...jevAudit(date, 0, 'JEV_V59'),
    strategyProtocolHashes: [protocolHash],
    entries: [],
    orders: [],
    fills: [],
    postedFeeDebitMicros: '0',
    pendingFees: 0,
  })
  const tradedV59Day = (
    date: Session['date'],
    protocolHash: string,
    grossUsd: number,
    postedCashUsd: number,
  ): Session => {
    const source = sessionWithGross(date, Math.round(grossUsd * 1_000_000), 1)
    return {
      ...source,
      strategyProtocolHashes: [protocolHash],
      postedFeeDebitMicros: usdMicros(postedCashUsd),
      entries: source.entries.map((entry) => ({
        ...entry,
        sleeve: 'JEV_V59',
        symbol: 'NVDA',
        holdMinutes: 119,
      })),
      orders: source.orders.map((order) => ({ ...order, symbol: 'NVDA' })),
      fills: source.fills.map((fill) => ({ ...fill, symbol: 'NVDA', feeMicros: '0' })),
    }
  }

  const d21 = zeroFillDay('2026-12-21', morningHash)
  const d22 = zeroFillDay('2026-12-22', rollingHash)
  const d23 = tradedV59Day('2026-12-23', vetoHash, 671.52, 2.39)
  const d24 = tradedV59Day('2026-12-24', currentHash, -567.89, 1.73)
  const mixedWeekAudit = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: [d21, d22, d23, d24],
  })

  const mixedCard = Result.getOrThrow(buildScorecard({ intraday: [mixedWeekAudit] }))
  const mixedReport = Result.getOrThrow(buildWeeklyAttributionReport({ audit: mixedWeekAudit, scorecard: mixedCard }))
  expect(mixedReport.week.sessions).toEqual(['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'])
  expect(mixedReport.accounts.intraday.netPnlMicros).toBeNull()
  expect(mixedReport.accounts.intraday.tradedNotionalMicros).toBeNull()
  expect(mixedReport.accounts.intraday.sessionsWithNetPnl).toBe(4)
  expect(mixedReport.accounts.intraday.sessionsWithReturns).toBe(0)
  expect(mixedReport.accounts.intraday.slippage).toMatchObject({ cohort: 'JEV_V59', samples: 0, meanBps: null })
  expect(mixedReport.accounts.intraday.protocolCohorts).toHaveLength(4)
  expect(
    mixedReport.accounts.intraday.protocolCohorts?.map((c) => [
      c.strategyProtocol,
      c.sessions,
      c.zeroFillSessions,
      c.netRealizedMicros,
    ]),
  ).toEqual([
    [morningHash, 1, 1, '0'],
    [rollingHash, 1, 1, '0'],
    [vetoHash, 1, 0, '669130000'],
    [currentHash, 1, 0, '-569620000'],
  ])
  const md = renderWeeklyAttributionMarkdown(mixedReport)
  expect(md).toContain('Pooled weekly totals and slippage are withheld')
  expect(md).toContain(currentHash.slice(0, 12))
  expect(md).toContain('-$569.62')

  // Pairing with a matching single-day Dec 24 scorecard succeeds; mismatched hash rejects.
  const d24Audit = { ...mixedWeekAudit, sessions: [mixedWeekAudit.sessions[3]!] }
  const d24Card = Result.getOrThrow(
    buildScorecard(
      { intraday: [d24Audit] },
      { intradayAccountId: intradayId, date: '2026-12-24', strategyProtocol: currentHash },
    ),
  )
  const withDaily = Result.getOrThrow(buildWeeklyAttributionReport({ audit: mixedWeekAudit, scorecard: d24Card }))
  expect(withDaily.scorecard).toEqual({ gate: Gate.Incomplete, matchedAuditSessions: 1 })
  const wrongDaily = {
    ...d24Card,
    intraday: { ...d24Card.intraday, slippage: { ...d24Card.intraday.slippage, strategyProtocol: vetoHash } },
  }
  rejects({ audit: mixedWeekAudit, scorecard: wrongDaily }, 'MixedJevProtocols')

  // Pending fee never counts as free or settled in protocolCohorts.
  const pendingAudit = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: [d23, { ...d24, pendingFees: 1 }],
  })
  const pendingReport = Result.getOrThrow(buildWeeklyAttributionReport({ audit: pendingAudit }))
  const pendingCohort = pendingReport.accounts.intraday.protocolCohorts?.find((c) => c.strategyProtocol === currentHash)
  expect(pendingCohort).toMatchObject({ settledSessions: 0, feesMicros: null, netRealizedMicros: null })

  // Uniform single-hash v59 week pools normally and emits protocolCohorts.
  const d28 = tradedV59Day('2026-12-28', currentHash, 513.06, 3.68)
  const d28Audit = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: [d28],
  })
  const uniformReport = Result.getOrThrow(buildWeeklyAttributionReport({ audit: d28Audit }))
  expect(uniformReport.accounts.intraday.netPnlMicros).toBe('509380000')
  // A retained receipt can disagree with the top-level status. Never credit a still-pending debit.
  const conflicting = structuredClone(d28Audit)
  const fees = conflicting.sessions[0]!.xenonAttribution!.fees
  fees.feeSettlementStatus = 'PENDING'
  fees.pendingFees = 1
  const conflictedCard = Result.getOrThrow(buildScorecard({ intraday: [conflicting] }))
  const conflictedWeek = Result.getOrThrow(buildWeeklyAttributionReport({ audit: conflicting }))
  expect(conflictedCard.sessions[0]?.netMicros).toBeNull()
  expect(conflictedWeek.accounts.intraday.netPnlMicros).toBeNull()
  expect(conflictedWeek.accounts.intraday.protocolCohorts?.[0]?.settledSessions).toBe(0)
  expect(conflictedWeek.accounts.intraday.protocolCohorts).toEqual(conflictedCard.protocolCohorts)
  expect(uniformReport.accounts.intraday.protocolCohorts).toHaveLength(1)
  expect(uniformReport.accounts.intraday.protocolCohorts?.[0]).toMatchObject({
    strategyProtocol: currentHash,
    netRealizedMicros: '509380000',
  })

  const awaiting = tradedV59Day('2026-12-29', currentHash, -966.84, 0)
  const provisional = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: [d28, awaiting],
  })
  expect(provisional.sessions[1]?.evidence.feeSettlementStatus).toBe('AWAITING_POSTING')
  const card = Result.getOrThrow(buildScorecard({ intraday: [provisional] }))
  expect(card.intraday.cumulativeNetMicros).toBeNull()
  expect(card.sessions[1]?.netMicros).toBeNull()
  const provisionalWeek = Result.getOrThrow(buildWeeklyAttributionReport({ audit: provisional }))
  expect(provisionalWeek.accounts.intraday.netPnlMicros).toBeNull()
  expect(provisionalWeek.accounts.intraday.protocolCohorts).toEqual(card.protocolCohorts)
  expect(provisionalWeek.accounts.intraday.protocolCohorts?.[0]).toMatchObject({
    grossRealizedMicros: '-453780000',
    settledSessions: 1,
    settledNetMicros: '509380000',
    feesMicros: null,
    netRealizedMicros: null,
  })
  expect(renderWeeklyAttributionMarkdown(provisionalWeek)).toContain('provisional')
  expect(renderWeeklyAttributionMarkdown(provisionalWeek)).toContain('$509.38 (1/2)')

  const { strategyProtocolHashes: _missing, ...unbound } = d24
  const missingHash = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: [d23, unbound],
  })
  const unverified = Result.getOrThrow(buildWeeklyAttributionReport({ audit: missingHash })).accounts.intraday
  expect(unverified.sessionsWithNetPnl).toBe(1)
  expect(unverified.protocolCohorts?.[1]).toMatchObject({
    strategyProtocol: null,
    settledSessions: 0,
    netRealizedMicros: null,
  })
  const unnamed = { ...missingHash, sessions: [missingHash.sessions[1]!] }
  const noBinding = Result.getOrThrow(buildWeeklyAttributionReport({ audit: unnamed }))
  expect(noBinding.accounts.intraday.netPnlMicros).toBeNull()
  const boundDaily = Result.getOrThrow(
    buildScorecard(
      { intraday: [unnamed] },
      { intradayAccountId: intradayId, date: d24.date, strategyProtocol: currentHash },
    ),
  )
  const boundWeek = Result.getOrThrow(buildWeeklyAttributionReport({ audit: unnamed, scorecard: boundDaily }))
  expect(boundWeek.accounts.intraday.netPnlMicros).toBe('-569620000')

  // Cross-cohort hash mixing (v58 vs v59) still rejects with MixedJevProtocols.
  const v58Audit = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: [
      { ...jevAudit('2026-12-22', 1, 'JEV_V58'), strategyProtocolHashes: [jevPrograms.JEV_V58.strategyProtocol] },
      d23,
    ],
  })
  rejects({ audit: v58Audit }, 'MixedJevProtocols')
})

const jevCohorts = [
  'JEV_V49',
  'JEV_V50',
  'JEV_V51',
  'JEV_V52',
  'JEV_V53',
  'JEV_V54',
  'JEV_V55',
  'JEV_V56',
  'JEV_V57',
  'JEV_V58',
] as const

test.each([...jevCohorts])(
  'preserves settled %s returns and keeps daily slippage separate from B0 qualification',
  (cohort) => {
    const program = jevPrograms[cohort]
    const other =
      cohort === 'JEV_V49'
        ? 'JEV_V50'
        : cohort === 'JEV_V50'
          ? 'JEV_V49'
          : cohort === 'JEV_V51'
            ? 'JEV_V52'
            : cohort === 'JEV_V52'
              ? 'JEV_V53'
              : cohort === 'JEV_V53'
                ? 'JEV_V54'
                : cohort === 'JEV_V54'
                  ? 'JEV_V55'
                  : cohort === 'JEV_V55'
                    ? 'JEV_V56'
                    : cohort === 'JEV_V56'
                      ? 'JEV_V57'
                      : cohort === 'JEV_V57'
                        ? 'JEV_V58'
                        : 'JEV_V57'
    const input = fixture(2)
    input.audit = analyzeProfitability({
      schemaVersion: 'bayn.live-profitability-evidence.v3',
      sessions: [jevAudit(dates[0], 4, cohort), jevAudit(dates[1], 6, cohort)],
    })
    input.accountEvidence.intraday.auditSha256 = hash(input.audit)
    const scorecard = Result.getOrThrow(
      buildScorecard(
        { intraday: [{ ...input.audit, sessions: [input.audit.sessions[0]] }] },
        {
          intradayAccountId: intradayId,
          date: dates[0],
          strategyProtocol: program.strategyProtocol,
        },
      ),
    )
    const report = Result.getOrThrow(buildWeeklyAttributionReport({ ...input, scorecard }))
    expect(report.scorecard).toEqual({ gate: Gate.Incomplete, matchedAuditSessions: 1 })
    expect(report.accounts.intraday).toMatchObject({
      netPnlMicros: '40000000',
      status: AttributionStatus.Watch,
      slippage: { cohort, samples: 2, meanBps: 5, medianBps: null, budgetBps: null, status: AttributionStatus.Watch },
    })
    const markdown = renderWeeklyAttributionMarkdown(report)
    expect(markdown).toContain(program.label)
    expect(markdown).not.toContain(jevPrograms[other].label)
    expect(markdown).not.toContain('B0')
    expect(Result.isFailure(buildWeeklyKnowledgeDelta(report, commit))).toBe(true)
    expect(
      Result.isFailure(
        buildWeeklyAttributionReport({ ...input, scorecard: { ...scorecard, QUALIFICATION_GATE: Gate.Pass } }),
      ),
    ).toBe(true)

    const wrongProtocol = {
      ...scorecard,
      intraday: {
        ...scorecard.intraday,
        slippage: { ...scorecard.intraday.slippage, strategyProtocol: jevPrograms[other].strategyProtocol },
      },
    }
    expect(Result.isFailure(buildWeeklyAttributionReport({ ...input, scorecard: wrongProtocol }))).toBe(true)

    input.audit.sessions[1] = analyzeProfitability({
      schemaVersion: 'bayn.live-profitability-evidence.v3',
      sessions: [jevAudit(dates[1], 6, other)],
    }).sessions[0]
    input.accountEvidence.intraday.auditSha256 = hash(input.audit)
    rejects(input, 'MixedJevProtocols')
    input.audit.sessions[1] = fixture(2).audit.sessions[1]
    input.accountEvidence.intraday.auditSha256 = hash(input.audit)
    const mixed = Result.getOrThrow(buildWeeklyAttributionReport(input))
    expect(mixed.accounts.intraday.status).toBe(AttributionStatus.Breach)
    expect(mixed.accounts.intraday.netPnlMicros).toBeNull()
  },
)

test('decodes JEV_V58 Xenon v2d scorecards with xenonDiagnostics deterministically', () => {
  const program = jevPrograms.JEV_V58
  const makeMultiHorizonSession = (
    date: Session['date'],
    tag: 'F1_DIR_SEMI' | 'F3_W1B_ETF' | 'P2_MID_SEMI',
    hold: number,
  ): Session => {
    const source = auditSession(date, 20, 4)
    return {
      ...source,
      entries: source.entries.map((entry) => ({
        ...entry,
        sleeve: 'JEV_V58',
        symbol: 'NVDA',
        holdMinutes: hold,
        xenonTag: tag,
        barCloseAt: at(date, '14:32'),
        decidedAt: `${date}T14:32:00.400Z`,
      })),
      skippedEntries: [
        {
          id: `skip-${date}`,
          sleeve: 'JEV_V58',
          symbol: 'AMD',
          side: OrderSide.Sell,
          xenonTag: 'F3_W1A_S',
          reason: EntrySkipReason.ShortBidDepth,
          plannedNotionalMicros: '21000000000',
          barCloseAt: at(date, '15:00'),
          decidedAt: `${date}T15:00:00.300Z`,
          detail: 'Displayed bid depth below minimum',
        },
      ],
      orders: source.orders.map((order) => ({
        ...order,
        symbol: 'NVDA',
        ...(order.entryId === null
          ? {}
          : { submitStartedAt: `${date}T14:32:00.600Z`, brokerAckAt: `${date}T14:32:00.900Z` }),
      })),
      fills: source.fills.map((fill) => ({ ...fill, symbol: 'NVDA' })),
    }
  }
  const audit = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: [
      makeMultiHorizonSession(dates[0], 'F1_DIR_SEMI', 119),
      makeMultiHorizonSession(dates[1], 'F3_W1B_ETF', 90),
      makeMultiHorizonSession(dates[2], 'P2_MID_SEMI', 149),
    ],
  })
  const scorecard = Result.getOrThrow(
    buildScorecard(
      {
        intraday: [{ ...audit, sessions: [audit.sessions[0]!] }],
      },
      {
        intradayAccountId: intradayId,
        date: dates[0],
        strategyProtocol: program.strategyProtocol,
      },
    ),
  )
  expect(scorecard).toHaveProperty('xenonDiagnostics')
  expect('shadowComparison' in scorecard).toBe(false)
  const accountEvidence = {
    schemaVersion: 'bayn.weekly-attribution-evidence.v1',
    intraday: { accountId: intradayId, auditSha256: hash(audit) },
  }
  const first = Result.getOrThrow(buildWeeklyAttributionReport({ audit, scorecard, accountEvidence }))
  const second = Result.getOrThrow(buildWeeklyAttributionReport({ audit, scorecard, accountEvidence }))
  expect(renderWeeklyAttributionJson(first)).toBe(renderWeeklyAttributionJson(second))
  expect(renderWeeklyAttributionMarkdown(first)).toBe(renderWeeklyAttributionMarkdown(second))
  expect(first.scorecard).toEqual({ gate: Gate.Incomplete, matchedAuditSessions: 1 })
  const diagnostics = scorecard.xenonDiagnostics!
  expect(diagnostics.byTag[0]).toMatchObject({ afterDirectFeesMicros: '20060000' })
  expect(diagnostics.byTag[0]).not.toHaveProperty('netRealizedMicros')
  const retained = {
    ...scorecard,
    xenonDiagnostics: {
      ...diagnostics,
      byTag: diagnostics.byTag.map(({ afterDirectFeesMicros, ...row }) => ({
        ...row,
        netRealizedMicros: afterDirectFeesMicros,
      })),
    },
  }
  expect(Result.getOrThrow(buildWeeklyAttributionReport({ audit, scorecard: retained, accountEvidence }))).toEqual(
    first,
  )
  expect(first.accounts.intraday).toMatchObject({
    netPnlMicros: '60000000',
    status: AttributionStatus.Watch,
    slippage: { cohort: 'JEV_V58', samples: 3, status: AttributionStatus.Watch },
  })
  // Unknown top-level scorecard keys must remain strictly rejected.
  expect(
    Result.isFailure(
      buildWeeklyAttributionReport({
        audit,
        scorecard: { ...scorecard, unexpectedExtraKey: true },
        accountEvidence,
      }),
    ),
  ).toBe(true)
})

test('supports future JEV_V59 Xenon+Jev scorecards while rejecting bogus cohorts, qualification Pass, and mismatched audits', () => {
  const v58Audit = analyzeProfitability({
    schemaVersion: 'bayn.live-profitability-evidence.v3',
    sessions: [jevAudit(dates[0], 4, 'JEV_V58')],
  })
  const v58Scorecard = Result.getOrThrow(
    buildScorecard(
      { intraday: [v58Audit] },
      { intradayAccountId: intradayId, date: dates[0], strategyProtocol: jevPrograms.JEV_V58.strategyProtocol },
    ),
  )
  const v59Protocol = jevPrograms.JEV_V59.strategyProtocol
  const v59Scorecard = {
    ...v58Scorecard,
    xenonDiagnostics: {
      ...v58Scorecard.xenonDiagnostics!,
      attribution: {
        sessions: 1,
        phaseGrossMicros: { openingBasket: '20000000', morningOverlay: '0', rolling: '0' },
        unhedgedOpeningLegCount: 1,
        concentration: {
          topSymbol: 'NVDA',
          topSymbolGrossMicros: '20000000',
          topSymbolShareOfGross: 1,
          grossExcludingTopSymbolMicros: '0',
        },
        cancellations: {
          submittedEntryOrders: 2,
          filledEntryOrders: 1,
          canceledZeroFillEntryOrders: 1,
          expiredZeroFillEntryOrders: 0,
          rejectedEntryOrders: 0,
        },
        modeledResumedTaf2027FeesMicros: '15000',
        jevFilter: {
          rawEvaluations: 2,
          uniqueEvaluations: 2,
          usableAnswers: 2,
          unusableAnswers: 0,
          activeAdmitted: 2,
          activeRejected: 0,
          counterfactualConvictionAdmitted: 0,
          counterfactualConvictionRejected: 2,
          basketDropped: 0,
        },
      },
    },
    intraday: {
      ...v58Scorecard.intraday,
      slippage: {
        ...v58Scorecard.intraday.slippage,
        cohort: 'JEV_V59',
        strategyProtocol: v59Protocol,
      },
    },
  }
  const retiredShadowScorecard = {
    ...v59Scorecard,
    shadowComparison: {
      schemaVersion: 'bayn.prospective-shadow-comparison.v2' as const,
      mode: 'shadow' as const,
      grantsLiveCapitalAuthority: false as const,
      cohortId: 'bayn.prospective-shadow-cohort.v1',
      totalLiveSessions: 1,
      challengers: [
        {
          challengerId: 'xenon-v2d-theoretical-parity',
          strategyName: 'xenon-intraday-core',
          protocolSchemaVersion: 'bayn.jev.protocol.v59',
          matchedSessions: 1,
          incompleteSessions: 0,
          cumulativeLiveNetMicros: '20000000',
          cumulativeChallengerNetMicros: '25000000',
          cumulativeExcessNetMicros: '5000000',
          netExcludingBestThreeMicros: null,
          excessExcludingBestThreeMicros: null,
          meanDailyExcessBps: 2.5,
          entryFillRateDelta: 0,
          entryVsSignalSlippageDeltaBps: 0,
          roundTripSlippageDeltaBps: 0,
          eProcessWealth: '1000000000',
          eProcessInitialWealth: '1000000000',
          qualified: false,
          decayed: false,
          firstSelectionStep: null,
          status: 'CONTINUE' as const,
        },
      ],
      contentHash: sha,
    },
  }
  const decodeCard = Schema.decodeUnknownResult(ScorecardReceipt, strictParseOptions)
  expect(Result.isSuccess(decodeCard(v59Scorecard))).toBe(true)
  expect(Result.isFailure(decodeCard(retiredShadowScorecard))).toBe(true)
  expect(
    Result.isFailure(
      buildWeeklyAttributionReport({
        audit: v58Audit,
        scorecard: retiredShadowScorecard,
        accountEvidence: {
          schemaVersion: 'bayn.weekly-attribution-evidence.v1',
          intraday: { accountId: intradayId, auditSha256: hash(v58Audit) },
        },
      }),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      decodeCard({
        ...v59Scorecard,
        intraday: {
          ...v59Scorecard.intraday,
          slippage: { ...v59Scorecard.intraday.slippage, strategyProtocol: 'f'.repeat(64) },
        },
      }),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      decodeCard({
        ...v59Scorecard,
        intraday: {
          ...v59Scorecard.intraday,
          slippage: { ...v59Scorecard.intraday.slippage, cohort: 'JEV_V60', strategyProtocol: 'f'.repeat(64) },
        },
      }),
    ),
  ).toBe(true)
  expect(
    Result.isSuccess(
      decodeCard({
        ...v59Scorecard,
        intraday: {
          ...v59Scorecard.intraday,
          slippage: {
            ...v59Scorecard.intraday.slippage,
            cohort: 'JEV_V60',
            strategyProtocol: jevPrograms.JEV_V60.strategyProtocol,
          },
        },
      }),
    ),
  ).toBe(true)
  expect(
    Result.isSuccess(
      decodeCard({
        ...v59Scorecard,
        intraday: {
          ...v59Scorecard.intraday,
          slippage: {
            ...v59Scorecard.intraday.slippage,
            cohort: 'JEV_V60',
            strategyProtocol: candidateJevProtocolV60OrderFlowIdentity.protocolHash,
          },
        },
      }),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      decodeCard({
        ...v59Scorecard,
        intraday: {
          ...v59Scorecard.intraday,
          slippage: {
            ...v59Scorecard.intraday.slippage,
            cohort: 'JEV_V59',
            strategyProtocol: candidateJevProtocolV60OrderFlowIdentity.protocolHash,
          },
        },
      }),
    ),
  ).toBe(true)
  expect(
    Result.isSuccess(
      decodeCard({
        ...v59Scorecard,
        intraday: {
          ...v59Scorecard.intraday,
          slippage: { ...v59Scorecard.intraday.slippage, cohort: 'JEV_V99', strategyProtocol: 'f'.repeat(64) },
        },
      }),
    ),
  ).toBe(true)
  expect(
    Result.isSuccess(
      decodeCard({
        ...v59Scorecard,
        intraday: {
          ...v59Scorecard.intraday,
          slippage: { ...v59Scorecard.intraday.slippage, strategyProtocol: null },
        },
      }),
    ),
  ).toBe(true)
  // Cannot attest ETF qualification or use invalid cohort/protocol values.
  expect(Result.isFailure(decodeCard({ ...v59Scorecard, QUALIFICATION_GATE: Gate.Pass }))).toBe(true)
  expect(
    Result.isFailure(
      decodeCard({
        ...v59Scorecard,
        intraday: {
          ...v59Scorecard.intraday,
          slippage: { ...v59Scorecard.intraday.slippage, strategyProtocol: 'not-a-sha' },
        },
      }),
    ),
  ).toBe(true)
  for (const bogusCohort of ['JEV_V48', 'JEV_V58_BAD', 'JEV_V00']) {
    expect(
      Result.isFailure(
        decodeCard({
          ...v59Scorecard,
          intraday: {
            ...v59Scorecard.intraday,
            slippage: { ...v59Scorecard.intraday.slippage, cohort: bogusCohort },
          },
        }),
      ),
    ).toBe(true)
  }
  // Pairing a JEV_V59 scorecard with a JEV_V58 audit must fail closed with MixedJevProtocols.
  rejects(
    {
      audit: v58Audit,
      scorecard: v59Scorecard,
      accountEvidence: {
        schemaVersion: 'bayn.weekly-attribution-evidence.v1',
        intraday: { accountId: intradayId, auditSha256: hash(v58Audit) },
      },
    },
    'MixedJevProtocols',
  )
})

test('rolls up five aligned intraday sessions with Sharpe, drawdown, and slippage', () => {
  const report = Result.getOrThrow(buildWeeklyAttributionReport(fixture()))
  const { intraday } = report.accounts
  expect(report.week.sessions).toEqual([...dates])
  expect(report.status).toBe(AttributionStatus.Qualifying)
  expect(intraday.netPnlMicros).toBe('300000000')
  expect(intraday.annualizedSharpe).toBeCloseTo((Math.sqrt(252) * 0.003) / Math.sqrt(0.0000025), 8)
  expect(intraday.maxDrawdown).toBe(0)
  expect(intraday.slippage).toEqual({
    status: AttributionStatus.Qualifying,
    meanBps: 1,
    medianBps: 1,
    budgetBps: 2.5,
    complete: true,
    samples: 5,
  })
})

test('uses raw round trips to detect a >2.5 bp breach that would round down in the audit summary', () => {
  const input = fixture(1, 2.5000001)
  expect(input.audit.sessions[0].slippageGate.meanBps).toBe(2.5)
  const result = Result.getOrThrow(buildWeeklyAttributionReport(input))
  expect(result.status).toBe(AttributionStatus.Breach)
  expect(result.accounts.intraday.slippage.status).toBe(AttributionStatus.Breach)
  expect(result.accounts.intraday.slippage.meanBps).toBeGreaterThan(2.5)
  const atBudget = Result.getOrThrow(buildWeeklyAttributionReport(fixture(1, 2.5)))
  expect(atBudget.accounts.intraday.slippage.status).toBe(AttributionStatus.Watch)
  expect(atBudget.accounts.intraday.status).toBe(AttributionStatus.Breach)
})

test('unbound audit stays Watch without qualifying', () => {
  const { audit } = fixture(2)
  const report = Result.getOrThrow(buildWeeklyAttributionReport({ audit }))
  expect(report.status).toBe(AttributionStatus.Watch)
  expect(report.accounts.intraday.identityBound).toBe(false)
})

test('rejects mismatched audit digest attestation', () => {
  const input = fixture(2)
  rejects(
    {
      ...input,
      accountEvidence: { ...input.accountEvidence, intraday: { accountId: intradayId, auditSha256: sha } },
    },
    'AuditBindingMismatch',
  )
})

test('renders deterministic JSON and Markdown and includes a hash-matched daily scorecard', () => {
  const input = fixture()
  const scorecard = Result.getOrThrow(buildScorecard({ intraday: [input.audit] }))
  const report = Result.getOrThrow(buildWeeklyAttributionReport({ ...input, scorecard }))
  const markdown = renderWeeklyAttributionMarkdown(report)
  expect(report.scorecard).toEqual({ gate: Gate.Incomplete, matchedAuditSessions: 5 })
  expect(markdown).toContain('#1 Intraday v3 (QQQ + SMH)')
  expect(markdown).toContain('**QUALIFYING**')
  rejects(
    {
      ...input,
      scorecard: { ...scorecard, sessions: scorecard.sessions.map((row) => ({ ...row, auditSessionSha256: sha })) },
    },
    'ScorecardBindingMismatch',
  )
})

test('decodes scorecard execution quality summary with posted broker fee totals', () => {
  const input = fixture()
  const scorecard = Result.getOrThrow(
    buildScorecard({
      intraday: [input.audit],
      executionQuality: {
        windowSessions: 30,
        fillSlippage: [],
        orderChurn: [],
        postedFees: [
          {
            sessionDate: '2026-12-07',
            postedFeeDebitMicros: '2390000',
            postedCoinCostMicros: '0',
            pendingFeeCount: 0,
            cryptoFeeCount: 0,
          },
        ],
      },
    }),
  )
  const decoded = Schema.decodeUnknownSync(ScorecardReceipt, strictParseOptions)(scorecard)
  expect(decoded.executionQuality?.summary).toMatchObject({
    postedFeeDebitMicros: '2390000',
    pendingPostedFeeCount: 0,
    postedCoinCostMicros: '0',
    unverifiedFeeDateCount: 1,
    observedFeeMicros: '2390000',
    cryptoCashAccrualsUnverified: false,
    totalFeeMicros: null,
  })
  const report = Result.getOrThrow(buildWeeklyAttributionReport({ ...input, scorecard: decoded }))
  expect(report.scorecard).toEqual({ gate: Gate.Incomplete, matchedAuditSessions: 5 })
})

test('projects only verified aggregate rules and rejects an invalid provenance commit', () => {
  const input = fixture()
  const report = Result.getOrThrow(buildWeeklyAttributionReport(input))
  const delta = Result.getOrThrow(buildWeeklyKnowledgeDelta(report, commit))
  expect(delta).toMatchObject({
    kind: 'knowledge-delta',
    version: 1,
    sourceCommit: commit,
    verificationNote: expect.any(String),
  })
  expect(delta.rules.map(({ name }) => name)).toEqual(['Bayn B0 round-trip slippage, week of 2026-12-07'])
  for (const sensitive of [secret, email, intradayId, sha]) {
    expect(JSON.stringify(delta)).not.toContain(sensitive)
    expect(renderWeeklyAttributionJson(report)).not.toContain(sensitive)
  }
  const noVerifiedEvidence = Result.getOrThrow(buildWeeklyAttributionReport({ audit: input.audit }))
  expect(Result.isFailure(buildWeeklyKnowledgeDelta(noVerifiedEvidence, commit))).toBe(true)
  expect(Result.isFailure(buildWeeklyKnowledgeDelta(report, secret))).toBe(true)
  expect(
    Result.isFailure(buildWeeklyKnowledgeDelta({ ...report, week: { ...report.week, start: secret } }, commit)),
  ).toBe(true)
})

test('CLI emits a private proposal, refuses to overwrite, and rejects malformed JSON/schema before output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bayn-weekly-'))
  try {
    const input = fixture(1)
    const audit = join(dir, 'audit.json')
    const accountEvidence = join(dir, 'account-evidence.json')
    const delta = join(dir, 'knowledge-delta.json')
    const cli = join(import.meta.dir, 'bayn-weekly-attribution-report.ts')
    const args = ['--audit', audit, '--account-evidence', accountEvidence, '--format', 'json']
    const run = (output: string) =>
      Bun.spawnSync([process.execPath, cli, ...args, '--emit-knowledge-delta', output, '--source-commit', commit])
    await writeFile(audit, JSON.stringify(input.audit))
    await writeFile(accountEvidence, JSON.stringify(input.accountEvidence))

    const success = run(delta)
    expect(success.exitCode).toBe(0)
    expect(success.stdout.toString()).toContain('bayn.weekly-attribution-report.v2')
    const proposal = await readFile(delta, 'utf8')
    expect(proposal).toContain('knowledge-delta')
    expect(proposal).not.toContain(secret)
    expect((await stat(delta)).mode & 0o777).toBe(0o600)

    expect(run(delta).exitCode).not.toBe(0)
    expect(await readFile(delta, 'utf8')).toBe(proposal)
    expect(run(audit).exitCode).not.toBe(0)
    expect(await readFile(audit, 'utf8')).toBe(JSON.stringify(input.audit))

    const invalidPath = join(dir, 'must-not-write.json')
    for (const corrupt of [`{"broken":"${secret}`, JSON.stringify({ ...input.audit, [secret]: email })]) {
      await writeFile(audit, corrupt)
      const failed = run(invalidPath)
      const logs = failed.stdout.toString() + failed.stderr.toString()
      expect(failed.exitCode).not.toBe(0)
      expect(logs).not.toContain(secret)
      expect(logs).not.toContain(email)
      expect(logs).not.toContain(dir)
      expect(await Bun.file(invalidPath).exists()).toBe(false)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('interrupts outstanding reads, runs their finalizer once, and leaves defects in the defect channel', async () => {
  const args = ['--audit', 'one.json']
  let cleaned = 0
  await Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const fiber = yield* runWeeklyAttribution(args).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            readFileString: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(
                  Effect.sync(() => {
                    cleaned++
                  }),
                ),
              ),
          }),
        ),
        Effect.forkChild,
      )
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
    }),
  )
  expect(cleaned).toBe(1)
  const defect = new Error('read defect')
  const exit = await Effect.runPromiseExit(
    runWeeklyAttribution(args).pipe(
      Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({ readFileString: () => Effect.die(defect) })),
    ),
  )
  expect(Exit.isFailure(exit) && Result.getOrThrow(Cause.findDefect(exit.cause))).toBe(defect)
})

test('gates weekly attribution on awaiting-posting modeled fees across before, loss, partial, posted, zero-fill, and legacy receipts', () => {
  const zeroFeeAuditSession = (
    date: Session['date'],
    netUsd: number,
    postedFeeDebitMicros = '0',
    pendingFees = 0,
  ): Session => {
    const source = auditSession(date, netUsd, 1)
    return {
      ...source,
      fills: source.fills.map((fill) => ({ ...fill, feeMicros: '0' })),
      postedFeeDebitMicros,
      pendingFees,
    }
  }
  const makeBound = (sessions: readonly Session[]) => {
    const audit = analyzeProfitability({
      schemaVersion: 'bayn.live-profitability-evidence.v3',
      sessions: [...sessions],
    })
    return {
      audit,
      accountEvidence: {
        schemaVersion: 'bayn.weekly-attribution-evidence.v1' as const,
        intraday: { accountId: intradayId, auditSha256: hash(audit) },
      },
    }
  }

  // Before posting: B0 stays Watch, net withheld, knowledge delta rejected.
  const beforeInput = makeBound([zeroFeeAuditSession('2026-12-07', 20, '0', 0)])
  expect(beforeInput.audit.sessions[0]!.evidence.feeSettlementStatus).toBe('AWAITING_POSTING')
  const beforeReport = Result.getOrThrow(buildWeeklyAttributionReport(beforeInput))
  expect(beforeReport.status).toBe(AttributionStatus.Watch)
  expect(beforeReport.accounts.intraday.netPnlMicros).toBeNull()
  expect(beforeReport.accounts.intraday.sessionsWithNetPnl).toBe(0)
  expect(Result.isFailure(buildWeeklyKnowledgeDelta(beforeReport, commit))).toBe(true)
  const beforeCard = Result.getOrThrow(buildScorecard({ intraday: [beforeInput.audit] }))
  Schema.decodeUnknownSync(ScorecardReceipt, strictParseOptions)(beforeCard)

  const unpriced = makeBound([zeroFeeAuditSession('2026-01-05', 20)])
  expect(unpriced.audit.sessions[0]!.evidence.feeSettlementStatus).toBe('UNVERIFIED_FEES')
  const unpricedReport = Result.getOrThrow(buildWeeklyAttributionReport(unpriced))
  expect(unpricedReport.status).toBe(AttributionStatus.Watch)
  expect(unpricedReport.accounts.intraday.netPnlMicros).toBeNull()
  expect(Result.isFailure(buildWeeklyKnowledgeDelta(unpricedReport, commit))).toBe(true)

  // Loss before posting: stays Breach while net remains null.
  const lossInput = makeBound([zeroFeeAuditSession('2026-12-07', -20, '0', 0)])
  const lossReport = Result.getOrThrow(buildWeeklyAttributionReport(lossInput))
  expect(lossReport.status).toBe(AttributionStatus.Breach)
  expect(lossReport.accounts.intraday.netPnlMicros).toBeNull()

  // Partial posting: stays Watch with net withheld.
  const partialInput = makeBound([zeroFeeAuditSession('2026-12-07', 20, '10000', 1)])
  const partialReport = Result.getOrThrow(buildWeeklyAttributionReport(partialInput))
  expect(partialReport.status).toBe(AttributionStatus.Watch)
  expect(partialReport.accounts.intraday.netPnlMicros).toBeNull()

  // After actual posting: QUALIFYING with exact ledger net (gross = 20_100_000, posted = 10_000 -> 20_090_000).
  const afterInput = makeBound([zeroFeeAuditSession('2026-12-07', 20, '10000', 0)])
  expect(afterInput.audit.sessions[0]!.evidence.feeSettlementStatus).toBe('SETTLED_POSTED_FEES')
  const afterReport = Result.getOrThrow(buildWeeklyAttributionReport(afterInput))
  expect(afterReport.status).toBe(AttributionStatus.Qualifying)
  expect(afterReport.accounts.intraday.netPnlMicros).toBe('20090000')
  expect(afterReport.accounts.intraday.sessionsWithNetPnl).toBe(1)
  const afterCard = Result.getOrThrow(buildScorecard({ intraday: [afterInput.audit] }))
  Schema.decodeUnknownSync(ScorecardReceipt, strictParseOptions)(afterCard)

  // Zero-fee / no-trade session settles cleanly at zero.
  const noTradeSource = zeroFeeAuditSession('2026-12-07', 0, '0', 0)
  const noTradeInput = makeBound([{ ...noTradeSource, entries: [], orders: [], fills: [] }])
  const noTradeReport = Result.getOrThrow(buildWeeklyAttributionReport(noTradeInput))
  expect(noTradeReport.accounts.intraday.sessionsWithNetPnl).toBe(1)
  expect(noTradeReport.accounts.intraday.netPnlMicros).toBe('0')

  // Jev protocolCohorts withhold fees/net before posting and settle cleanly after posting.
  const currentHash = xenonV59Protocols[3]!
  const jevRaw = (date: Session['date'], postedFeeDebitMicros: string): Session => ({
    ...zeroFeeAuditSession(date, 20, postedFeeDebitMicros, 0),
    strategyProtocolHashes: [currentHash],
    entries: auditSession(date, 20, 1).entries.map((e) => ({
      ...e,
      sleeve: 'JEV_V59',
      symbol: 'NVDA',
      holdMinutes: 119,
      xenonTag: 'F1_DIR_SEMI',
    })),
    orders: auditSession(date, 20, 1).orders.map((o) => ({ ...o, symbol: 'NVDA' })),
    fills: auditSession(date, 20, 1).fills.map((f) => ({ ...f, symbol: 'NVDA', feeMicros: '0' })),
  })
  const jevBefore = Result.getOrThrow(buildWeeklyAttributionReport(makeBound([jevRaw('2026-12-07', '0')])))
  expect(jevBefore.accounts.intraday.protocolCohorts?.[0]).toMatchObject({
    settledSessions: 0,
    grossRealizedMicros: '20100000',
    feesMicros: null,
    netRealizedMicros: null,
  })
  const jevAfter = Result.getOrThrow(buildWeeklyAttributionReport(makeBound([jevRaw('2026-12-07', '10000')])))
  expect(jevAfter.accounts.intraday.protocolCohorts?.[0]).toMatchObject({
    settledSessions: 1,
    grossRealizedMicros: '20100000',
    feesMicros: '10000',
    netRealizedMicros: '20090000',
  })

  // Retained pre-fix v4 Xenon receipt (missing evidence.feeSettlementStatus, legacy SETTLED_NO_POSTED_FEES) stays gated.
  const legacyBound = makeBound([jevRaw('2026-12-07', '0')])
  const legacySession = legacyBound.audit.sessions[0]!
  Reflect.deleteProperty(legacySession.evidence, 'feeSettlementStatus')
  Reflect.deleteProperty(legacySession.evidence, 'modeledSessionDateFeesMicros')
  legacySession.xenonAttribution!.fees.feeSettlementStatus = 'SETTLED_NO_POSTED_FEES'
  legacyBound.accountEvidence.intraday.auditSha256 = hash(legacyBound.audit)
  const legacyReport = Result.getOrThrow(buildWeeklyAttributionReport(legacyBound))
  expect(legacyReport.accounts.intraday.netPnlMicros).toBeNull()
  expect(legacyReport.accounts.intraday.protocolCohorts?.[0]).toMatchObject({
    settledSessions: 0,
    feesMicros: null,
    netRealizedMicros: null,
  })
})
