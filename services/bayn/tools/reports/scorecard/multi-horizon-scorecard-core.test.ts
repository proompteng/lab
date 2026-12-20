import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { NodeFileSystem } from '@effect/platform-node'
import { ConfigProvider, Effect, Layer, Redacted, Result } from 'effect'

import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import { canonicalHashV1Result } from '@/src/hash'
import { sipUniverse } from '@/src/market-data/sip/universe'
import { IntradayAlphaPhase } from '@/src/strategy/intraday-alpha/constants'
import { EquityKTrancheProfile } from '@/src/strategy/equity-ktranche/policy'
import { Profile, universe } from '@/src/strategy/macro-etf-core/policy'
import {
  type EquityKTrancheShadowReceipt,
  equityKTrancheShadowReceiptSchemaVersion,
} from '@/tools/equity-ktranche-runner/receipt'
import { isTransientConnectionCause, runScorecard } from '@/tools/reports/scorecard/bayn-daily-scorecard'
import { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { decodeAuditInput, type AuditEntry } from '@/tools/reports/live-profitability/evidence'
import type { Position } from '@/tools/macro-canary-runner/alpaca'
import { Mode, TimeInForce } from '@/tools/macro-canary-runner/contract'
import { etfs, historyLength, wave5dRevision } from '@/tools/macro-canary-runner/signals'
import { RunnerProfile } from '@/tools/macro-etf-core-runner/contract'
import {
  buildScorecard,
  Gate,
  renderScorecardJson,
  renderScorecardMarkdown,
} from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'

const digest = 'a'.repeat(64)
const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))
const at = (date: string, time: string) => `${date}T${time}Z`
const days = Array.from({ length: 31 }, (_, i) => new Date(Date.UTC(2026, 0, i + 2)))
  .filter((row) => row.getUTCDay() > 0 && row.getUTCDay() < 6)
  .map((row) => row.toISOString().slice(0, 10))
const calendar = days.map((date) => ({
  date,
  openAt: at(date, '14:30:00.000000000'),
  closeAt: at(date, '21:00:00.000'),
}))
const report = (
  { date, openAt, closeAt }: (typeof calendar)[number],
  pnl = '2000000',
  sleeve: AuditEntry['sleeve'] = IntradayAlphaPhase.NoiseAreaTrend,
  symbol = 'QQQ',
  holdMinutes = 120,
) => {
  const input = Result.getOrThrow(
    decodeAuditInput({
      schemaVersion: 'bayn.live-profitability-evidence.v3',
      sessions: [
        {
          date,
          asOf: at(date, '22:05:00.000'),
          expectedSession: null,
          dayStartAt: at(date, '05:00:00.000'),
          calendar: { openAt: openAt.replace(/\.0+Z$/, '.000Z'), closeAt },
          openingEquityMicros: '100000000000',
          openingPositions: [],
          positionMarks: [],
          entries: [
            {
              id: 'entry',
              sleeve,
              symbol,
              side: OrderSide.Buy,
              quantityAtoms: '1000000000',
              signalMicros: '100000000',
              referenceMicros: '100000000',
              holdMinutes,
            },
          ],
          orders: [
            {
              id: 'enter',
              entryId: 'entry',
              side: OrderSide.Buy,
              openedAt: at(date, '15:00:00.000000001'),
              terminalAt: at(date, '15:00:00.000000003'),
            },
            {
              id: 'exit',
              entryId: null,
              side: OrderSide.Sell,
              openedAt: at(date, '15:40:00.000000001'),
              terminalAt: at(date, '15:40:00.000000003'),
            },
          ].map((order) => ({
            ...order,
            parentId: null,
            symbol,
            type: OrderType.Limit,
            status: OrderStatus.Filled,
            quantityAtoms: '1000000000',
            limitMicros: order.side === OrderSide.Buy ? '100010000' : '100000000',
            exitReferenceMicros: order.side === OrderSide.Buy ? null : '100000000',
            stopMicros: null,
            protective: false,
          })),
          fills: [
            {
              id: 'a',
              orderId: 'enter',
              side: OrderSide.Buy,
              at: at(date, '15:00:00.000000002'),
              priceAtoms: '100010000000',
              realizedMicros: '0',
            },
            {
              id: 'b',
              orderId: 'exit',
              side: OrderSide.Sell,
              at: at(date, '15:40:00.000000002'),
              priceAtoms: '100000000000',
              realizedMicros: pnl,
            },
          ].map((fill) => ({ ...fill, symbol, quantityAtoms: '1000000000', feeMicros: '0' })),
          reconciliation: {
            at: at(date, '22:01:00.000'),
            positionsAt: at(date, '22:00:00.000'),
            exact: true,
            coversActivity: true,
            positionCount: 0,
            positions: [],
          },
          controller: [
            {
              id: 'pass',
              at: at(date, '15:01:00.000'),
              noAdmissibleCut: false,
              closeMarketDataUnavailable: false,
              closeWindowExpired: false,
            },
          ],
          market: { bars: [], quotes: [] },
          postedFeeDebitMicros: '0',
          pendingFees: 0,
          missingFillEvents: 0,
          unverifiedDecisions: 0,
        },
      ],
    }),
  )
  return analyzeProfitability(input)
}

const coreAccount = '11111111-1234-4234-8123-000000000001'
const canaryAccount = '11111111-1234-4234-8123-000000000002'
const common = (date: string, prior: string, accountId: string, positions: Position[] = []) => ({
  broker: 'alpaca-paper',
  signalSession: prior,
  signalCloseAt: at(prior, '21:00:00.000'),
  executionSession: date,
  executionOpenAt: at(date, '14:30:00.000000000'),
  tif: TimeInForce.Open,
  barSha256: digest,
  rawSizingBars: { feed: 'sip', timeframe: '1Day', adjustment: 'raw', rows: [] },
  reconciliation: {
    account: {
      id: accountId,
      status: 'ACTIVE',
      currency: 'USD',
      equity: '200000',
      cash: '200000',
      buying_power: '200000',
      account_blocked: false,
      trading_blocked: false,
      trade_suspended_by_user: false,
    },
    openOrders: [],
    positions,
  },
})
const basePlan = () => ({
  blocked: null,
  rebalanceDue: false,
  budgetCents: 15_000_000,
  cashCents: 20_000_000,
  buyingPowerCents: 20_000_000,
  equityCents: 20_000_000,
  managedGrossCents: 0,
  overnightCapCents: 15_000_000,
  intradayCapCents: 18_000_000,
  maximumProjectedGrossCents: 0,
  remainingIntradayGrossCents: 18_000_000,
  buyLimitNotionalCents: 0,
  orders: [],
})
const excluded = ['QQQ', 'SMH']
const signalBars = { feed: 'sip', timeframe: '1Day', adjustment: 'all' }
const dollars = (value: number) => BigInt(value) * 1_000_000n
const signed = <A extends { executionSession: string }>(receipt: A) => ({
  ...receipt,
  planSha256: hash(receipt),
  mode: Mode.Shadow,
  timestamp: at(receipt.executionSession, '13:00:00.123456789'),
})
const resign = <A extends ReturnType<typeof signed>>(receipt: A) => {
  const { planSha256: _digest, mode, timestamp, ...material } = receipt
  return { ...receipt, planSha256: hash(material), mode, timestamp }
}
const coreReceipt = (date: string, prior: string, profile: typeof RunnerProfile.F2 | typeof RunnerProfile.F4) =>
  signed({
    ...common(date, prior, coreAccount),
    schemaVersion: 'bayn.macro-etf-core-rebalance-receipt.v1',
    profile,
    configuredExclusions: excluded,
    configuredBudgetCents: 15_000_000,
    signalBars: { ...signalBars, sessions: 268, snapshotSha256: digest, missingCandidates: [] },
    allocation: {
      components: [
        {
          profile: profile === RunnerProfile.F2 ? Profile.F2 : Profile.F4,
          policyHash: digest,
          signal: {
            policyHash: digest,
            signalDate: prior,
            signalCloseAt: Date.parse(at(prior, '21:00:00')),
            executionDate: date,
            executionOpenAt: Date.parse(at(date, '14:30:00')),
            weights: universe.map((symbol) => Number(symbol === 'SHY')),
          },
        },
      ],
      excludedSymbols: excluded,
      targets: universe.map((symbol) => ({ symbol, weight: Number(symbol === 'SHY') })),
    },
    plan: {
      ...basePlan(),
      managedGrossCents: 10_000_000,
      maximumProjectedGrossCents: 10_000_000,
      reservedGrossCents: 0,
      reviewDue: true,
      collarBps: 15,
      deadbandBps: 1000,
    },
  })
const canaryReceipt = (date: string, prior: string) =>
  signed({
    ...common(date, prior, canaryAccount),
    schemaVersion: 'bayn.macro-canary-rebalance-receipt.v1',
    strategyRevision: wave5dRevision,
    signalBars: { ...signalBars, sessions: historyLength, firstSession: '2024-10-10', macroSeedSessions: 1_000 },
    signals: {
      reviewedAt: prior,
      reviewDue: false,
      canaries: [],
      canaryProtection: 0,
      tsmomScores: etfs.map((symbol) => ({ symbol, value: 0 })),
      macro: {
        quadrant: 'Stagflation',
        credit: 0,
        inflation: 0,
        dollar: 0,
        unsmoothedWeights: etfs.map((symbol) => ({ symbol, value: Number(symbol === 'SHY') })),
      },
      sleeves: [],
      idleShyWeight: 0,
      // Strategic O1 targets are pre-exclusion; actionable plan sizing must zero QQQ.
      targetWeights: etfs.map((symbol) => ({ symbol, weight: Number(symbol === 'QQQ') })),
    },
    plan: {
      ...basePlan(),
      excludedSymbols: excluded,
      excludedTargetWeight: 1,
      driftBand: 0.1,
      collarBp: 15,
      sizing: etfs.map((symbol) => ({
        symbol,
        managed: symbol !== 'QQQ',
        referenceMicros: 100000000,
        currentWeight: 0,
        targetWeight: 0,
        outsideBand: false,
      })),
      managedGrossCents: 5_000_000,
      maximumProjectedGrossCents: 5_000_000,
      otherGrossCents: 0,
      usedBuyScale: 1,
      sellLimitNotionalCents: 0,
      referenceNotionalMicros: 0,
      expectedTurnover: 0,
      expectedSleeveTurnover: 0,
    },
  })
const campaign = (count = 20, profile: typeof RunnerProfile.F2 | typeof RunnerProfile.F4 = RunnerProfile.F4) => {
  const selected = calendar.slice(0, count)
  const intraday = selected.map((session) => report(session))
  const prior = (i: number) => days[i - 1] ?? '2025-12-31'
  return {
    intraday,
    macroCore: selected.map(({ date }, i) => coreReceipt(date, prior(i), profile)),
    macroCanary: selected.map(({ date }, i) => canaryReceipt(date, prior(i))),
    qualification: {
      schemaVersion: 'bayn.multi-horizon-qualification-evidence.v1',
      policy: 'bayn.intraday-alpha-policy.v3',
      paperAccountSha256: digest,
      protocolSha256: digest,
      calendarSourceSha256: digest,
      riskCostPolicySha256: digest,
      calendar: selected,
      proofs: intraday.flatMap(({ sessions }) =>
        sessions.map((audit) => ({
          date: audit.date,
          auditSessionSha256: hash(audit),
          sourceSha256: digest,
          intradayPeakGrossMicros: dollars(30_000).toString(),
          riskCostMicros: '500000',
          stopEvidenceComplete: true,
        })),
      ),
    },
  }
}
type Bundle = ReturnType<typeof campaign>
const score = (input: unknown) => {
  const result = buildScorecard(input)
  if (Result.isFailure(result)) throw Redacted.value(result.failure.cause)
  return result.success
}
const changeAudit = (
  bundle: Bundle,
  i: number,
  update: (audit: Bundle['intraday'][number]['sessions'][number]) => void,
) => {
  const audit = bundle.intraday[i].sessions[0]
  update(audit)
  bundle.qualification.proofs[i].auditSessionSha256 = hash(audit)
}
const setSlip = (bundle: Bundle, i: number, roundTripBps: number[]) =>
  changeAudit(bundle, i, (audit) => {
    audit.slippageGate.roundTripBps = roundTripBps
    audit.slippageGate.samples = roundTripBps.length
    audit.metrics.roundTrip.samples = roundTripBps.length
  })

test.each(['JEV_V44', 'JEV_V45', 'JEV_V46', 'JEV_V47'] as const)(
  'keeps %s daily P&L separate from ETF qualification',
  (sleeve) => {
    const session = calendar[0]
    const audit = report(session, '-43080000', sleeve)
    const data = { intraday: [audit], macroCore: [], macroCanary: [] }
    const result = Result.getOrThrow(
      buildScorecard(data, { date: session.date, intradayAccountId: 'paper', strategyProtocol: null }),
    )
    expect(result.intraday.cumulativeNetMicros).toBe('-43080000')
    expect(result.observedAuditSessions).toBe(1)
    expect(result.intraday.slippage.samples).toBe(0)
    expect(result.QUALIFICATION_GATE).toBe(Gate.Fail)
    expect(result.blockingReasons.join(' ')).toContain('outside Pure-ETF v3')
    expect(result.cleanPaperSessions).toBe(0)
    expect(result.registeredSessions).toBe(0)
  },
)

const jevScope = {
  date: calendar[0].date,
  intradayAccountId: 'paper',
  strategyProtocol: '25b8842766f47968a77b9780804f9510c7c7ff6d68fde885d990a862806897cd',
}
const jevDay = (symbol = 'MU', holdMinutes = 45) => report(calendar[0], '14180000', 'JEV_V49', symbol, holdMinutes)
const scoreJevDay = (audit: ReturnType<typeof report>, strategyProtocol: string | null = jevScope.strategyProtocol) =>
  Result.getOrThrow(
    buildScorecard({ intraday: [audit], macroCore: [], macroCanary: [] }, { ...jevScope, strategyProtocol }),
  )

test('reports Jev v49 PAPER round trips without ETF thresholds or economic qualification', () => {
  const audit = jevDay()
  const result = scoreJevDay(audit)
  expect(result.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(result.intraday.cumulativeNetMicros).toBe('14180000')
  expect(result.intraday.slippage).toEqual({
    cohort: 'JEV_V49',
    strategyProtocol: jevScope.strategyProtocol,
    samples: 1,
    medianBps: 1,
    meanBps: 1,
  })
  expect(result.sessions[0].slippage).toEqual({ samples: 1, medianBps: 1, meanBps: 1 })
  expect(result.sessions[0].auditSessionSha256).toBe(hash(audit.sessions[0]))
  expect(result.cleanPaperSessions).toBe(0)
  expect(result.blockingReasons.join(' ')).toContain('registered forward system assessment')
  const text = renderScorecardMarkdown(result)
  expect(text).toContain('Jev v49')
  expect(text).not.toMatch(/B0|Pure-ETF|20 required clean|PAPER v3/)
})

test('Jev v50 binds its own protocol and excludes v49 from pooled performance', () => {
  const hash50 = '3d74ade257f5ee40ffbea5eabb2559542e103fa9c7c868e238dac7ff399bd62a'
  const current = report(calendar[0], '14180000', 'JEV_V50', 'MU', 45)
  const card = scoreJevDay(current, hash50)
  expect(card.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(card.intraday.cumulativeNetMicros).toBe('14180000')
  expect(card.intraday.slippage).toEqual({
    cohort: 'JEV_V50',
    strategyProtocol: hash50,
    samples: 1,
    medianBps: 1,
    meanBps: 1,
  })
  expect(renderScorecardMarkdown(card)).toContain('Jev v50')
  expect(renderScorecardMarkdown(card)).not.toContain('Jev v49')
  expect(scoreJevDay(current, jevScope.strategyProtocol).QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(scoreJevDay(jevDay(), hash50).QUALIFICATION_GATE).toBe(Gate.Fail)
  const retained = report(calendar[1], '14180000', 'JEV_V49', 'MU', 45)
  expect(Result.isFailure(buildScorecard({ intraday: [current, retained], macroCore: [], macroCanary: [] }))).toBe(true)
  const etf = campaign(2)
  etf.intraday = [current, retained]
  for (const [index, audit] of etf.intraday.entries())
    etf.qualification.proofs[index].auditSessionSha256 = hash(audit.sessions[0])
  expect(Result.isFailure(buildScorecard(etf))).toBe(true)
  current.sessions[0].metrics.timedExitBreaches = 1
  expect(scoreJevDay(current, hash50).sessions[0].critical).toContain('MISSED_TIMED_EXIT')
})

test('Jev v51 and v52 bind their own protocols and reject cross-version and historical-plus-current mixing', () => {
  const v51Protocol = jevPrograms.JEV_V51.strategyProtocol
  const v52Protocol = jevPrograms.JEV_V52.strategyProtocol
  const v50Protocol = jevPrograms.JEV_V50.strategyProtocol
  const v51Day = report(calendar[0], '14180000', 'JEV_V51', 'AAPL', 45)
  const v51Card = scoreJevDay(v51Day, v51Protocol)
  expect(v51Card.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(v51Card.intraday.slippage).toEqual({
    cohort: 'JEV_V51',
    strategyProtocol: v51Protocol,
    samples: 1,
    medianBps: 1,
    meanBps: 1,
  })
  expect(renderScorecardMarkdown(v51Card)).toContain('Jev v51')

  const v52Day = report(calendar[0], '14180000', 'JEV_V52', 'MU', 45)
  const v52Card = scoreJevDay(v52Day, v52Protocol)
  expect(v52Card.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(v52Card.intraday.slippage).toEqual({
    cohort: 'JEV_V52',
    strategyProtocol: v52Protocol,
    samples: 1,
    medianBps: 1,
    meanBps: 1,
  })
  expect(renderScorecardMarkdown(v52Card)).toContain('Jev v52')
  expect(scoreJevDay(v52Day, v50Protocol).QUALIFICATION_GATE).toBe(Gate.Fail)

  const v50Day = report(calendar[1], '14180000', 'JEV_V50', 'MU', 45)
  expect(Result.isFailure(buildScorecard({ intraday: [v52Day, v50Day], macroCore: [], macroCanary: [] }))).toBe(true)

  const v44Day = report(calendar[2], '14180000', 'JEV_V44', 'NVDA', 15)
  expect(Result.isFailure(buildScorecard({ intraday: [v44Day, v50Day], macroCore: [], macroCanary: [] }))).toBe(true)
  const v44Mismatch = scoreJevDay(report(calendar[0], '14180000', 'JEV_V44', 'NVDA', 15), v50Protocol)
  expect(v44Mismatch.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(v44Mismatch.sessions[0].critical.join(' ')).toContain('Jev v50')

  const v41Day = report(calendar[3], '14180000', 'JEV_V41', 'NVDA', 15)
  expect(Result.isFailure(buildScorecard({ intraday: [v41Day, v50Day], macroCore: [], macroCanary: [] }))).toBe(true)
})

test('Jev v49 still blocks controller, timed exit, unsettled fees and incomplete slippage evidence', () => {
  const audit = jevDay()
  const day = audit.sessions[0]
  day.controller.noAdmissibleCut = 1
  day.metrics.timedExitBreaches = 1
  day.evidence.pendingFees = 1
  day.evidence.unverifiedDecisions = 1
  day.metrics.unmeasuredRoundTrips = 1
  const result = scoreJevDay(audit)
  expect(result.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(result.sessions[0].critical).toEqual(expect.arrayContaining(['NO_ADMISSIBLE_CUT', 'MISSED_TIMED_EXIT']))
  expect(result.sessions[0].missing).toEqual(
    expect.arrayContaining(['Pending fees: 1', 'Unverified decisions: 1', 'Incomplete Jev v49 round-trip evidence']),
  )
})

test('includes Jev v49 closed earnings only after fees settle on an exact flat ledger', () => {
  const audit = jevDay()
  const day = audit.sessions[0]
  day.controller.noAdmissibleCut = 1
  expect(scoreJevDay(audit).intraday.cumulativeNetMicros).toBe('14180000')
  day.evidence.pendingFees = 1
  expect(scoreJevDay(audit).intraday.cumulativeNetMicros).toBeNull()
  day.evidence.pendingFees = 0
  day.evidence.reconciliationExact = false
  expect(scoreJevDay(audit).sessions[0].netMicros).toBeNull()
  day.evidence.reconciliationExact = true
  day.metrics.unallocatedPostedFeesMicros = '5390000'
  expect(scoreJevDay(audit).sessions[0].netMicros).toBeNull()
  day.metrics.realizedMicros = '19570000'
  expect(scoreJevDay(audit).sessions[0].netMicros).toBe('14180000')
})

test('Jev v49 requires the approved protocol, candidate set, holding limit and complete fill attribution', () => {
  const wrongSleeve = jevDay()
  wrongSleeve.sessions[0].bySleeve[0].sleeve = 'JEV_V47'
  const missingAttribution = jevDay()
  missingAttribution.sessions[0].bySymbol.length = 0
  const mixed = jevDay()
  mixed.sessions[0].slippageGate = report(calendar[0]).sessions[0].slippageGate
  for (const result of [
    scoreJevDay(jevDay(), null),
    scoreJevDay(jevDay(), digest),
    scoreJevDay(jevDay('QQQ')),
    scoreJevDay(jevDay('NVDA', 46)),
    scoreJevDay(wrongSleeve),
    scoreJevDay(missingAttribution),
    scoreJevDay(mixed),
    scoreJevDay(report(calendar[0])),
  ]) {
    expect(result.QUALIFICATION_GATE).toBe(Gate.Fail)
    expect(result.sessions[0].critical.join(' ')).toContain('Jev v49')
  }
  const local = score({ intraday: [jevDay()], macroCore: [], macroCanary: [] })
  expect(local.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(local.intraday.slippage).toMatchObject({ cohort: 'JEV_V49', strategyProtocol: null })
  expect(local.sessions[0].missing).toContain('Jev v49 strategy protocol is unverified')
  const etf = campaign(1)
  etf.intraday = [jevDay()]
  etf.qualification.proofs[0].auditSessionSha256 = hash(etf.intraday[0].sessions[0])
  expect(score(etf).blockingReasons.join(' ')).toContain('outside Pure-ETF v3')
})

test('rejects unsupported strategy names in an audit', () => {
  const audit = report(calendar[0])
  const first = audit.sessions[0]
  const replaced = { ...first, entries: first.entries.map((e) => ({ ...e, sleeve: 'JEV_UNREGISTERED' })) }
  expect(
    Result.isFailure(
      buildScorecard({ intraday: [{ ...audit, sessions: [replaced] }], macroCore: [], macroCanary: [] }),
    ),
  ).toBe(true)
})

test('20 clean F2/F4 PAPER sessions pass exactly at $150k/$180k gross and 2.5 bp median', () => {
  for (const profile of [RunnerProfile.F2, RunnerProfile.F4] as const) {
    const data = campaign(20, profile)
    expect(data.intraday[0].sessions[0].slippageGate.roundTripBps).toEqual([1])
    data.intraday.forEach((_, i) => setSlip(data, i, [2.5]))
    const result = score(data)
    expect(result.QUALIFICATION_GATE).toBe(Gate.Pass)
    expect(result.cleanPaperSessions).toBe(20)
    expect(result.blockingReasons).toEqual([])
    expect(result.intraday).toMatchObject({
      cumulativeNetMicros: '40000000',
      rolling20NetMicros: '40000000',
      cumulativeRiskAdjustedNetMicros: '30000000',
      slippage: { samples: 20, medianBps: 2.5, meanBps: 2.5, promotionBps: 2.5, breakevenBps: 11.2 },
      gapThroughCount: 0,
      noAdmissibleCutCount: 0,
      eodStrandedCount: 0,
    })
    expect(result.sessions[0]).toMatchObject({
      overnightGrossMicros: dollars(150_000).toString(),
      combinedGrossMicros: dollars(180_000).toString(),
      macroCore: { profile },
      sip: { gate: Gate.Incomplete },
    })
    expect(renderScorecardMarkdown(result)).toContain('QUALIFICATION_GATE: PASS')
  }
})

test('reports true pooled median rather than the mean or a median of daily medians, and a rolling 20-session net', () => {
  const data = campaign(21)
  changeAudit(data, 0, (audit) => {
    audit.metrics.netRealizedMicros = '-3000000'
    audit.metrics.realizedMicros = '-3000000'
  })
  for (let i = 0; i < 20; i++) setSlip(data, i, [5])
  setSlip(
    data,
    20,
    Array.from({ length: 21 }, () => 0),
  )
  const result = score(data)
  expect(result.intraday.slippage).toMatchObject({ samples: 41, medianBps: 0 })
  expect(result.intraday.slippage.meanBps).toBeCloseTo(100 / 41)
  expect(result.intraday.cumulativeNetMicros).toBe('37000000')
  expect(result.intraday.rolling20NetMicros).toBe('40000000')
  expect(result.QUALIFICATION_GATE).toBe(Gate.Pass)
  const reordered = {
    ...data,
    intraday: data.intraday.toReversed(),
    macroCore: data.macroCore.toReversed(),
    macroCanary: data.macroCanary.toReversed(),
  }
  expect(Result.getOrThrow(renderScorecardJson(score(reordered)))).toBe(Result.getOrThrow(renderScorecardJson(result)))
})

test('missing calendar days, proof, receipts and raw samples cannot silently qualify', () => {
  const data = campaign()
  data.macroCanary.pop()
  data.intraday.shift()
  data.qualification.proofs.splice(2, 1)
  changeAudit(data, 2, (audit) => Reflect.deleteProperty(audit.slippageGate, 'roundTripBps'))
  const result = score(data)
  expect(result.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(result.blockingReasons.join('\n')).toContain('Missing Macro canary receipt')
  expect(result.blockingReasons.join('\n')).toContain('Missing intraday audit')
  expect(result.blockingReasons.join('\n')).toContain('PAPER v3 scope, peak gross and risk/cost proof is missing')
  expect(result.blockingReasons.join('\n')).toContain('individual B0 round-trip slippage samples are unavailable')
  expect(result.intraday.cumulativeNetMicros).toBeNull()
  expect(result.intraday.rolling20NetMicros).toBeNull()
  expect(score(campaign(19)).QUALIFICATION_GATE).toBe(Gate.Incomplete)
  const { qualification: _qualification, ...diagnostic } = data
  expect(score(diagnostic).QUALIFICATION_GATE).toBe(Gate.Incomplete)
})

test('a day with preopen checks alone fails even when the audit omits its controller alert', () => {
  const data = campaign(20)
  changeAudit(data, 0, (audit) => {
    const window = audit.controller.window
    if (window === null) throw new Error('Missing fixture session')
    window.passes = 0
    window.longestGapMs = Date.parse(window.endAt) - Date.parse(window.startAt)
  })
  const result = score(data)
  expect(result.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(result.blockingReasons.join('\n')).toContain('NO_SESSION_CONTROLLER_PASSES')
})

test('rejects controller coverage inflated beyond the number of daily passes', () => {
  const data = campaign(20)
  changeAudit(data, 0, (audit) => {
    audit.controller.passes = 0
  })
  const result = score(data)
  expect(result.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(result.blockingReasons.join('\n')).toContain('Controller coverage conflicts')
})

test('flags actionable overlaps, observed anomalies and both gross cap violations even with other gaps', () => {
  const data = campaign(1)
  const core = data.macroCore[0]
  core.allocation.targets[universe.indexOf('SMH')].weight = 0.01
  core.plan.maximumProjectedGrossCents++
  data.macroCore[0] = resign(core)
  const canary = data.macroCanary[0]
  canary.plan.sizing[etfs.indexOf('QQQ')].targetWeight = 0.1
  data.macroCanary[0] = resign(canary)
  changeAudit(data, 0, (audit) => {
    audit.metrics.gapThroughIncidents = 1
    audit.metrics.nonFlatEodPositions = 1
    audit.controller.noAdmissibleCut = 2
  })
  const result = score(data)
  expect(result.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(result.intraday).toMatchObject({ gapThroughCount: 1, noAdmissibleCutCount: 2, eodStrandedCount: 1 })
  expect(result.blockingReasons.join('\n')).toContain('SMH has positive effective target weight')
  expect(result.blockingReasons.join('\n')).toContain('QQQ has positive effective target weight')
  expect(result.blockingReasons.join('\n')).toContain('Combined overnight gross exceeds $150,000')
  expect(result.blockingReasons.join('\n')).toContain('Overnight plus intraday peak gross exceeds $180,000')
  expect(result.blockingReasons.join('\n')).toContain('STOP_LIMIT_GAP_THROUGH')
  expect(result.blockingReasons.join('\n')).toContain('NO_ADMISSIBLE_CUT')
  expect(result.blockingReasons.join('\n')).toContain('NON_FLAT_EOD')
})

test('daily diagnostics report isolated next-open shadow plans without qualifying or losing today’s audit', () => {
  const { intraday, macroCore, macroCanary, qualification } = campaign(2)
  const date = calendar[0].date
  const next = calendar[1].date
  const scope = { date, intradayAccountId: '00000000-0000-4000-8000-000000000000', strategyProtocol: null }
  const core = macroCore[1]
  for (const target of core.allocation.targets) target.weight = Number(target.symbol === 'QQQ')
  const isolated = {
    intraday: [intraday[0]],
    macroCore: [resign({ ...core, timestamp: at(date, '22:00:00') })],
    macroCanary: [{ ...macroCanary[1], timestamp: at(date, '22:00:00') }],
  }
  const result = Result.getOrThrow(buildScorecard(isolated, scope))
  expect(result.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(result.blockingReasons.join('\n')).toContain('not shared-account qualification evidence')
  expect(result.blockingReasons.join('\n')).not.toContain('overlaps intraday v3')
  expect(result.sessions.find((row) => row.date === next)?.macroCore?.mode).toBe(Mode.Shadow)
  const stale = Result.getOrThrow(
    buildScorecard({ ...isolated, macroCore: [{ ...macroCore[0], timestamp: at('2025-12-31', '22:00:00') }] }, scope),
  )
  expect(stale.blockingReasons.join('\n')).toContain('Missing fresh macro ETF core receipt')
  expect(result.intraday.cumulativeNetMicros).toBe(intraday[0].sessions[0].metrics.netRealizedMicros)
  expect(score(isolated).QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(Result.isFailure(buildScorecard(isolated, { ...scope, intradayAccountId: coreAccount }))).toBe(true)
  expect(Result.isFailure(buildScorecard({ ...isolated, qualification }, scope))).toBe(true)
  const paperCore = Result.getOrThrow(
    buildScorecard({ ...isolated, macroCore: [{ ...isolated.macroCore[0], mode: Mode.PaperSubmit }] }, scope),
  )
  expect(paperCore.sessions.find((row) => row.date === next)?.macroCore?.mode).toBe(Mode.PaperSubmit)
})

test('shared inventory is counted once without netting independent plans', () => {
  const data = campaign(1)
  const canary = data.macroCanary[0]
  canary.reconciliation.account.id = coreAccount
  canary.plan.maximumProjectedGrossCents = 5_250_000
  data.macroCanary[0] = resign(canary)
  data.macroCore[0].plan.maximumProjectedGrossCents = 10_100_000
  data.macroCore[0] = resign(data.macroCore[0])
  expect(score(data).sessions[0].overnightGrossMicros).toBe(dollars(103_500).toString())
  data.macroCanary[0] = resign({
    ...canary,
    reconciliation: {
      ...canary.reconciliation,
      positions: [{ symbol: 'SHY', side: 'long' as const, qty: '1', market_value: '100' }],
    },
  })
  expect(score(data).blockingReasons.join('\n')).toContain('disagree on shared account inventory')
})

test('a recomputed plan hash cannot hide broker gross', () => {
  const data = campaign(1)
  const canary = data.macroCanary[0]
  canary.reconciliation.positions.push({ symbol: 'SHY', side: 'long', qty: '600', market_value: '60000' })
  data.macroCanary[0] = resign(canary)
  const result = score(data)
  expect(result.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(result.sessions[0].overnightGrossMicros).toBe(dollars(160_000).toString())
  expect(result.blockingReasons.join('\n')).toContain('inventory gross does not cover the broker reconciliation')
  expect(result.blockingReasons.join('\n')).toContain('Combined overnight gross exceeds $150,000')
})

test('fails on a fractional excess above the slippage gate or zero cumulative risk-adjusted net', () => {
  const data = campaign()
  data.intraday.forEach((_, i) => setSlip(data, i, [2.50000001]))
  expect(score(data).blockingReasons.join('\n')).toContain('Pooled B0 median 2.50000001 bp exceeds 2.5 bp')
  data.intraday.forEach((_, i) => setSlip(data, i, [2]))
  data.qualification.proofs.forEach((proof) => {
    proof.riskCostMicros = '2000000'
  })
  expect(score(data).QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(score(data).blockingReasons).toContain('Cumulative risk-adjusted net is not positive')
})

test('rejects duplicates, macro tampering and intraday proof digest mismatches', () => {
  const data = campaign(1)
  expect(Result.isFailure(buildScorecard({ ...data, intraday: [...data.intraday, ...data.intraday] }))).toBe(true)
  expect(Result.isFailure(buildScorecard({ ...data, macroCore: [...data.macroCore, ...data.macroCore] }))).toBe(true)
  expect(Result.isFailure(buildScorecard({ ...data, macroCanary: [...data.macroCanary, ...data.macroCanary] }))).toBe(
    true,
  )
  data.macroCore[0].plan.maximumProjectedGrossCents++
  const tampered = buildScorecard(data)
  expect(Result.isFailure(tampered) && Redacted.value(tampered.failure.cause)).toMatchObject({
    _tag: 'DigestMismatch',
    field: 'planSha256',
  })
  data.macroCore[0] = resign(data.macroCore[0])
  data.intraday[0].sessions[0].metrics.realizedMicros = '999'
  const mismatch = buildScorecard(data)
  expect(Result.isFailure(mismatch) && Redacted.value(mismatch.failure.cause)).toMatchObject({
    _tag: 'DigestMismatch',
    field: 'auditSessionSha256',
  })
})

test('retains schema issues while redacting supplied receipt values', () => {
  const data = campaign(1)
  const invalid = buildScorecard({
    ...data,
    macroCore: [{ ...data.macroCore[0], timestamp: 'secret-never-print' }],
  })
  if (Result.isSuccess(invalid)) throw new Error('expected schema error')
  expect(Redacted.value(invalid.failure.cause)).toHaveProperty('issue')
  expect(String(invalid.failure)).not.toContain('secret-never-print')
  expect(JSON.stringify(invalid.failure)).not.toContain('secret-never-print')
})

test('uses execution date, preserves nanosecond differences and never substitutes a signal-date receipt', () => {
  const data = campaign(1)
  data.macroCore[0] = resign({ ...data.macroCore[0], executionOpenAt: at(days[0], '14:30:00.000000001') })
  const wrongOpen = score(data)
  expect(wrongOpen.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(wrongOpen.blockingReasons.join('\n')).toContain('signal/next-open calendar mismatch')
  data.macroCore[0] = coreReceipt(days[1], days[0], RunnerProfile.F2)
  const tomorrow = score(data)
  expect(tomorrow.sessions[0].macroCore).toBeNull()
  expect(tomorrow.sessions[1].macroCore?.profile).toBe(RunnerProfile.F2)
})

test('keeps the verifier SIP shadow gate separate, including failed checks, missing receipts and duplicate rejection', () => {
  const data = campaign()
  const number = { count: 5, median: 1, p75: 1, p95: 2 }
  const feed = {
    expectedBars: 390,
    barCount: 390,
    barCoverage: 1,
    quoteCount: 100,
    spreadBps: number,
    crossedQuotes: 0,
    lockedQuotes: 0,
    oneSidedQuotes: 0,
    staleQuotes: 0,
    staleQuoteRate: 0,
    barIngestLatencyMs: number,
    quoteIngestLatencyMs: number,
  }
  const checks = [
    'sip-universe',
    ...['QQQ', 'SMH', 'XLK', ...sipUniverse.benchmarks].map((symbol) => `sip-bar-coverage:${symbol}`),
    'sip-crossed-quotes',
    'sip-quote-ingest-latency',
    ...['QQQ', 'SMH', 'XLK'].map((symbol) => `sip-median-spread:${symbol}`),
  ].map((id) => ({ id, pass: true, criterion: id, actual: 1 }))
  const receipt = {
    schemaVersion: 'bayn.sip-shadow-parity-report.v1',
    session: calendar[0],
    expectedMinutes: 390,
    universe: {
      id: sipUniverse.id,
      expectedHash: sipUniverse.symbolHash,
      observedHash: sipUniverse.symbolHash,
      observedCount: sipUniverse.all73.length,
      missing: [],
      unexpected: [],
      mismatchedSipRows: 0,
    },
    gate: { pass: true, checks },
    pooled: { iex: feed, sip: feed, barCloseDivergenceBps: number },
    commonSymbolSpreads: { symbols: ['QQQ', 'SMH'], iex: number, sip: number, medianSpreadCompressionBps: 0.5 },
    bySymbol: ['QQQ', 'SMH', 'XLK', ...sipUniverse.benchmarks].map((symbol) => ({
      symbol,
      iex: feed,
      sip: feed,
      barCloseDivergenceBps: number,
      medianSpreadCompressionBps: 0.5,
    })),
  }
  expect(score({ ...data, sip: [receipt] }).sessions[0].sip).toMatchObject({ gate: Gate.Pass, observedSymbols: 73 })
  expect(Result.isFailure(buildScorecard({ ...data, sip: [receipt, receipt] }))).toBe(true)
  checks[0].pass = false
  receipt.gate.pass = false
  const failedReceipt = { ...receipt, universe: { ...receipt.universe, observedHash: digest } }
  const rejected = score({ ...data, sip: [failedReceipt] })
  expect(rejected.sessions[0].sip).toMatchObject({ gate: Gate.Fail, blockingChecks: ['sip-universe'] })
  expect(rejected.sessions[1].sip.gate).toBe(Gate.Incomplete)
  expect(rejected.QUALIFICATION_GATE).toBe(Gate.Pass)
})

test('CLI reads local receipt directories, writes private exclusive output and retains redacted JSON errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bayn-scorecard-test-'))
  try {
    const bundle = campaign()
    const intraday = join(root, 'intraday')
    const macroCore = join(root, 'macro-core')
    const macroCanary = join(root, 'macro-canary')
    const qualification = join(root, 'qualification.json')
    const output = join(root, 'scorecard.json')
    await Promise.all([intraday, macroCore, macroCanary].map((directory) => mkdir(directory)))
    await Promise.all([
      writeFile(
        join(intraday, 'sessions.json'),
        JSON.stringify([{ ...bundle.intraday[0], sessions: bundle.intraday.flatMap((row) => row.sessions) }]),
      ),
      writeFile(join(macroCore, 'sessions.json'), JSON.stringify(bundle.macroCore)),
      writeFile(join(macroCanary, 'sessions.json'), JSON.stringify(bundle.macroCanary)),
      writeFile(join(macroCanary, 'pending.jsonl'), 'invalid journal, not a receipt'),
      writeFile(qualification, JSON.stringify(bundle.qualification)),
    ])
    const args = [
      '--intraday-dir',
      intraday,
      '--macro-core-dir',
      macroCore,
      '--macro-canary-dir',
      macroCanary,
      '--qualification-file',
      qualification,
      '--output',
      output,
    ]
    const run = (argv: string[]) =>
      Effect.runPromise(
        runScorecard(argv).pipe(
          // @effect-diagnostics-next-line strictEffectProvide:off -- test runtime boundary
          Effect.provide(
            Layer.merge(
              NodeFileSystem.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: { BAYN_SCORECARD_FORMAT: 'json' } })),
            ),
          ),
          Effect.result,
        ),
      )
    expect(Result.isSuccess(await run(args))).toBe(true)
    const text = await readFile(output, 'utf8')
    expect(JSON.parse(text)).toMatchObject({
      schemaVersion: 'bayn.multi-horizon-scorecard.v1',
      QUALIFICATION_GATE: Gate.Pass,
    })
    expect((await stat(output)).mode & 0o777).toBe(0o600)
    expect(Result.isFailure(await run(args))).toBe(true)
    expect(await readFile(output, 'utf8')).toBe(text)
    await writeFile(join(intraday, 'bad.json'), 'bad-private-payload')
    const invalid = await run([...args.slice(0, -1), join(root, 'unused.json')])
    if (Result.isSuccess(invalid)) throw new Error('expected malformed JSON failure')
    expect(Redacted.value(invalid.failure.cause)).toHaveProperty('issue')
    expect(String(invalid.failure)).not.toContain('bad-private-payload')
    expect(await Bun.file(join(root, 'unused.json')).exists()).toBe(false)
    const cli = fileURLToPath(new URL('./bayn-daily-scorecard.ts', import.meta.url))
    const child = Bun.spawn([process.execPath, cli, ...args.slice(0, -2), '--format', 'json'], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(code).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('Cannot read or parse JSON: intraday audit JSON file #1')
    expect(stderr).not.toContain('bad-private-payload')
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

const macroV3Receipt = (date: string, prior: string, accountId = coreAccount, positions: Position[] = []) =>
  signed({
    ...common(date, prior, accountId, positions),
    schemaVersion: 'bayn.macro-v3-rebalance-receipt.v1',
    profile: 'V3',
    policyHash: digest,
    configuredExclusions: [],
    configuredBudgetCents: 1_000_000,
    signalBars: { ...signalBars, sessions: 268, snapshotSha256: digest, missingCandidates: [] },
    allocation: {
      f4PolicyHash: digest,
      f4SignalSession: prior,
      f4ReviewDue: true,
      o1ReviewDue: false,
      f4Share: 35 / 60,
      volatilityScale: 0.72,
      targetVolatility: 0.07,
      covarianceSessionsUsed: 126,
      excludedSymbols: [],
      f4Targets: universe.map((symbol) => ({ symbol, weight: Number(symbol === 'SHY') })),
      o1Targets: universe.map((symbol) => ({ symbol, weight: Number(symbol === 'GLD') })),
      targets: universe.map((symbol) => ({
        symbol,
        weight: symbol === 'SHY' ? 0.6 : symbol === 'GLD' ? 0.4 : 0,
      })),
    },
    plan: {
      ...basePlan(),
      budgetCents: 1_000_000,
      equityCents: 1_000_000,
      cashCents: 600_000,
      buyingPowerCents: 600_000,
      managedGrossCents: 400_000,
      maximumProjectedGrossCents: 1_000_000,
      reservedGrossCents: 0,
      reviewDue: true,
      rebalanceDue: true,
      collarBps: 15,
      deadbandBps: 1200,
      referenceNotionalMicros: 4_000_000_000,
      expectedTurnover: 0.2,
      expectedSleeveTurnover: 0.2,
    },
  })

test('daily scorecard uses the New York run date, not UTC or the next-open date', () => {
  const friday = '2026-11-27'
  const monday = '2026-11-30'
  const tuesday = '2026-12-01'
  const intradayAccountId = '00000000-0000-4000-8000-000000000000'
  const receipts = (date: string, next: string, closeAt: string, timestamp: string) => ({
    macroCore: [resign({ ...coreReceipt(next, date, RunnerProfile.F4), signalCloseAt: closeAt, timestamp })],
    macroCanary: [resign({ ...canaryReceipt(next, date), signalCloseAt: closeAt, timestamp })],
    macroV3: [resign({ ...macroV3Receipt(next, date), signalCloseAt: closeAt, timestamp })],
  })
  const fridayClose = at(friday, '18:00:00.000')
  const mondayClose = at(monday, '21:00:00.000')
  const audit = (date: string, closeAt: string) => [report({ date, openAt: at(date, '14:30:00.000'), closeAt })]
  const fridayPlans = receipts(friday, monday, fridayClose, '2026-11-28T01:20:00.000Z')
  const fridayScorecard = Result.getOrThrow(
    buildScorecard(
      { ...fridayPlans, intraday: audit(friday, fridayClose) },
      { date: friday, intradayAccountId, strategyProtocol: null },
    ),
  )
  expect(fridayScorecard.sessions.find(({ date }) => date === monday)).toMatchObject({
    macroCore: { mode: Mode.Shadow },
    macroCanary: { mode: Mode.Shadow },
    macroV3: { mode: Mode.Shadow },
  })

  const mondayScope = { date: monday, intradayAccountId, strategyProtocol: null }
  const mondayAudit = audit(monday, mondayClose)
  const stale = Result.getOrThrow(buildScorecard({ ...fridayPlans, intraday: mondayAudit }, mondayScope))
  expect(stale.blockingReasons).toContain('Missing fresh macro ETF core receipt')
  expect(stale.blockingReasons).toContain('Missing fresh macro canary receipt')
  expect(stale.macroV3).toMatchObject({ freshness: 'stale', staleReceipts: 1, latest: null })
  expect(stale.sessions[0]).toMatchObject({ date: monday, macroCore: null, macroCanary: null, macroV3: null })

  const mondayPlans = receipts(monday, tuesday, mondayClose, '2026-12-01T01:20:00.000Z')
  const fresh = Result.getOrThrow(buildScorecard({ ...mondayPlans, intraday: mondayAudit }, mondayScope))
  expect(fresh.sessions[0]).toMatchObject({
    date: monday,
    netMicros: mondayAudit[0].sessions[0].metrics.netRealizedMicros,
  })
  expect(fresh.sessions[1]).toMatchObject({
    date: tuesday,
    macroCore: { mode: Mode.Shadow },
    macroCanary: { mode: Mode.Shadow },
    macroV3: { mode: Mode.Shadow },
  })
  expect(fresh.macroV3).toMatchObject({ freshness: 'fresh', latestExecutionSession: tuesday })
  expect(fresh.QUALIFICATION_GATE).toBe(Gate.Incomplete)
})

test('reports Macro V3 shadow attribution, handles missing and stale receipts gracefully, and enforces shadow-only safety', () => {
  const { intraday, macroCore, macroCanary } = campaign(2)
  const date = calendar[0].date
  const next = calendar[1].date
  const scope = { date, intradayAccountId: '00000000-0000-4000-8000-000000000000', strategyProtocol: null }
  const core = resign({ ...macroCore[1], timestamp: at(date, '22:00:00') })
  const canary = { ...macroCanary[1], timestamp: at(date, '22:00:00') }
  const v3Positions: Position[] = [{ symbol: 'SHY', side: 'long', qty: '50', market_value: '4000.00' }]
  const freshV3 = resign({ ...macroV3Receipt(next, date, coreAccount, v3Positions), timestamp: at(date, '22:00:00') })

  // First run with missing Macro V3 receipt succeeds cleanly without crashing.
  const missing = Result.getOrThrow(
    buildScorecard({ intraday: [intraday[0]], macroCore: [core], macroCanary: [canary], macroV3: [] }, scope),
  )
  expect(missing.macroV3).toEqual({
    freshness: 'missing',
    freshSessions: 0,
    staleReceipts: 0,
    latestExecutionSession: null,
    latestTimestamp: null,
    latest: null,
  })
  expect(renderScorecardMarkdown(missing)).toContain('Macro V3 shadow: missing')

  // Fresh Macro V3 sharing the read-only macro-core shadow account reports equity, positions, turnover and freshness.
  const fresh = Result.getOrThrow(
    buildScorecard({ intraday: [intraday[0]], macroCore: [core], macroCanary: [canary], macroV3: [freshV3] }, scope),
  )
  expect(fresh.macroV3).toMatchObject({
    freshness: 'fresh',
    freshSessions: 1,
    staleReceipts: 0,
    latestExecutionSession: next,
    latest: {
      profile: 'V3',
      mode: Mode.Shadow,
      planSha256: freshV3.planSha256,
      equityCents: 1_000_000,
      budgetCents: 1_000_000,
      managedGrossCents: 400_000,
      positionCount: 1,
      expectedTurnover: 0.2,
      expectedSleeveTurnover: 0.2,
      volatilityScale: 0.72,
    },
  })
  expect(fresh.macroV3?.latest?.targetPositions).toEqual([
    { symbol: 'SHY', weight: 0.6 },
    { symbol: 'GLD', weight: 0.4 },
  ])
  expect(fresh.sessions.find((row) => row.date === next)?.macroV3?.profile).toBe('V3')
  expect(renderScorecardMarkdown(fresh)).toContain('Macro V3 shadow (fresh')

  // Stale Macro V3 receipt reports freshness='stale' without crashing.
  const staleV3 = resign({
    ...macroV3Receipt(date, '2025-12-31', coreAccount),
    timestamp: at('2025-12-31', '22:00:00'),
  })
  const stale = Result.getOrThrow(
    buildScorecard({ intraday: [intraday[0]], macroCore: [core], macroCanary: [canary], macroV3: [staleV3] }, scope),
  )
  expect(stale.macroV3).toEqual({
    freshness: 'stale',
    freshSessions: 0,
    staleReceipts: 1,
    latestExecutionSession: date,
    latestTimestamp: staleV3.timestamp,
    latest: null,
  })

  // Isolated paper-submit on Macro V3 (with shadow macro-core on the same account) succeeds cleanly and
  // uses Macro V3's executing projected gross (not shadow F4) for overnight exposure calculations,
  // while colliding dual paper-submit on the same account, intraday account collision, and tampered planSha256 fail closed.
  const v3Submitting = resign({
    ...macroV3Receipt(next, date, coreAccount, v3Positions),
    timestamp: at(date, '22:00:00'),
    plan: {
      ...freshV3.plan,
      maximumProjectedGrossCents: 12_000_000,
    },
  })
  const paperV3 = Result.getOrThrow(
    buildScorecard(
      {
        intraday: [intraday[0]],
        macroCore: [core],
        macroCanary: [{ ...canary, mode: Mode.PaperSubmit }],
        macroV3: [{ ...v3Submitting, mode: Mode.PaperSubmit }],
      },
      scope,
    ),
  )
  expect(paperV3.macroV3?.latest?.mode).toBe(Mode.PaperSubmit)
  expect(paperV3.sessions.find((row) => row.date === next)?.macroV3?.mode).toBe(Mode.PaperSubmit)
  expect(paperV3.sessions.find((row) => row.date === next)?.macroCanary?.mode).toBe(Mode.PaperSubmit)
  expect(renderScorecardMarkdown(paperV3)).toContain(`- Macro V3 paper-submit (fresh, session ${next}):`)
  // Shadow core has $50k projected gross, canary has $50k, while executing Macro V3 has $120k -> $170k (> $150k cap).
  expect(paperV3.sessions.find((row) => row.date === next)?.overnightGrossMicros).toBe(dollars(170_000).toString())
  expect(paperV3.blockingReasons.join('\n')).toContain('Combined overnight gross exceeds $150,000')

  // Qualification mode treats a date with an executing Macro V3 paper-submit receipt as a paper session requiring full bindings.
  const unregisteredPaperV3 = Result.getOrThrow(
    buildScorecard({
      intraday: [],
      macroCore: [],
      macroCanary: [],
      macroV3: [{ ...v3Submitting, mode: Mode.PaperSubmit }],
    }),
  )
  expect(unregisteredPaperV3.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(unregisteredPaperV3.blockingReasons).toContain(`${next}: No registered PAPER session calendar binding`)
  expect(unregisteredPaperV3.blockingReasons).toContain(`${next}: Missing intraday audit`)

  expect(
    Result.isFailure(
      buildScorecard(
        {
          intraday: [intraday[0]],
          macroCore: [{ ...core, mode: Mode.PaperSubmit }],
          macroCanary: [canary],
          macroV3: [{ ...freshV3, mode: Mode.PaperSubmit }],
        },
        scope,
      ),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      buildScorecard(
        {
          intraday: [intraday[0]],
          macroCore: [core],
          macroCanary: [canary],
          macroV3: [
            resign({
              ...macroV3Receipt(next, date, scope.intradayAccountId),
              timestamp: at(date, '22:00:00'),
            }),
          ],
        },
        scope,
      ),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      buildScorecard({
        intraday: [],
        macroCore: [],
        macroCanary: [],
        macroV3: [{ ...freshV3, plan: { ...freshV3.plan, budgetCents: 999 } }],
      }),
    ),
  ).toBe(true)
})

test('aggregates 0230 execution quality slippage and order churn overall, by strategy/symbol, and when views are empty', () => {
  const empty = score({
    intraday: [],
    macroCore: [],
    macroCanary: [],
    executionQuality: { windowSessions: 30, fillSlippage: [], orderChurn: [] },
  })
  expect(empty.executionQuality).toEqual({
    windowSessions: 30,
    observedSessions: 0,
    firstSession: null,
    lastSession: null,
    summary: {
      fillCount: 0,
      totalNotionalMicros: '0',
      totalFillFeeMicros: '0',
      limitBenchmarkFillCount: 0,
      avgLimitPriceImprovementBps: null,
      referenceBenchmarkFillCount: 0,
      avgReferenceSlippageBps: null,
      avgFillFeeBps: null,
      orderCount: 0,
      filledOrders: 0,
      canceledOrders: 0,
      expiredOrders: 0,
      rejectedOrders: 0,
      partiallyExecutedOrders: 0,
      intentOrderCount: 0,
      filledIntents: 0,
      cancelRatio: null,
      partialFillRate: null,
      ordersPerFilledIntent: null,
      replaceChurnRatio: null,
    },
    byStrategySymbol: [],
  })

  const fillSlippage = [
    {
      sessionDate: '2026-01-05',
      symbol: 'QQQ',
      side: OrderSide.Buy,
      strategyName: 'jev',
      strategyParameterSchemaVersion: 'bayn.intraday-alpha-policy.v3',
      fillCount: 2,
      totalNotionalMicros: '20000000000',
      totalFillFeeMicros: '200000',
      limitBenchmarkFillCount: 2,
      limitPriceImprovementBps: 1.5,
      limitPriceImprovementMicros: 3_000_000,
      limitBenchmarkNotionalMicros: 20_000_000_000,
      referenceBenchmarkFillCount: 2,
      referenceSlippageBps: -0.5,
      referenceSlippageMicros: -1_000_000,
      referenceBenchmarkNotionalMicros: 20_000_000_000,
      fillFeeBps: 0.1,
    },
    {
      sessionDate: '2026-01-06',
      symbol: 'QQQ',
      side: OrderSide.Sell,
      strategyName: 'jev',
      strategyParameterSchemaVersion: 'bayn.intraday-alpha-policy.v3',
      fillCount: 1,
      totalNotionalMicros: '10000000000',
      totalFillFeeMicros: '400000',
      limitBenchmarkFillCount: 1,
      limitPriceImprovementBps: 4.5,
      limitPriceImprovementMicros: 4_500_000,
      limitBenchmarkNotionalMicros: 10_000_000_000,
      referenceBenchmarkFillCount: 1,
      referenceSlippageBps: 1.0,
      referenceSlippageMicros: 1_000_000,
      referenceBenchmarkNotionalMicros: 10_000_000_000,
      fillFeeBps: 0.4,
    },
    {
      sessionDate: '2026-01-06',
      symbol: 'SMH',
      side: OrderSide.Buy,
      strategyName: 'jev',
      strategyParameterSchemaVersion: 'bayn.intraday-alpha-policy.v3',
      fillCount: 1,
      totalNotionalMicros: '10000000000',
      totalFillFeeMicros: '200000',
      limitBenchmarkFillCount: 1,
      limitPriceImprovementBps: 2.0,
      limitPriceImprovementMicros: 2_000_000,
      limitBenchmarkNotionalMicros: 10_000_000_000,
      referenceBenchmarkFillCount: 0,
      referenceSlippageBps: null,
      referenceSlippageMicros: 0,
      referenceBenchmarkNotionalMicros: 0,
      fillFeeBps: 0.2,
    },
  ]
  const orderChurn = [
    {
      sessionDate: '2026-01-05',
      symbol: 'QQQ',
      strategyName: 'jev',
      strategyParameterSchemaVersion: 'bayn.intraday-alpha-policy.v3',
      orderCount: 4,
      filledOrders: 2,
      canceledOrders: 2,
      expiredOrders: 0,
      rejectedOrders: 0,
      partiallyExecutedOrders: 1,
      intentOrderCount: 4,
      filledIntents: 2,
      cancelRatio: 0.5,
      partialFillRate: 0.25,
      ordersPerFilledIntent: 2,
    },
    {
      sessionDate: '2026-01-06',
      symbol: 'SMH',
      strategyName: 'jev',
      strategyParameterSchemaVersion: 'bayn.intraday-alpha-policy.v3',
      orderCount: 2,
      filledOrders: 1,
      canceledOrders: 0,
      expiredOrders: 1,
      rejectedOrders: 0,
      partiallyExecutedOrders: 0,
      intentOrderCount: 2,
      filledIntents: 1,
      cancelRatio: 0,
      partialFillRate: 0,
      ordersPerFilledIntent: 2,
    },
  ]

  const windowFilledIntents = {
    overall: 3,
    byStrategySymbol: [
      { strategyName: 'jev', symbol: 'QQQ', filledIntents: 2 },
      { strategyName: 'jev', symbol: 'SMH', filledIntents: 1 },
    ],
  }
  const result = score({
    intraday: [],
    macroCore: [],
    macroCanary: [],
    executionQuality: { windowSessions: 30, fillSlippage, orderChurn, windowFilledIntents },
  })
  const reordered = score({
    intraday: [],
    macroCore: [],
    macroCanary: [],
    executionQuality: {
      windowSessions: 30,
      fillSlippage: fillSlippage.toReversed(),
      orderChurn: orderChurn.toReversed(),
      windowFilledIntents: {
        overall: windowFilledIntents.overall,
        byStrategySymbol: windowFilledIntents.byStrategySymbol.toReversed(),
      },
    },
  })
  expect(Result.getOrThrow(renderScorecardJson(reordered))).toBe(Result.getOrThrow(renderScorecardJson(result)))

  expect(result.executionQuality).toMatchObject({
    windowSessions: 30,
    observedSessions: 2,
    firstSession: '2026-01-05',
    lastSession: '2026-01-06',
    summary: {
      fillCount: 4,
      totalNotionalMicros: '40000000000',
      totalFillFeeMicros: '800000',
      limitBenchmarkFillCount: 4,
      referenceBenchmarkFillCount: 3,
      orderCount: 6,
      filledOrders: 3,
      canceledOrders: 2,
      expiredOrders: 1,
      partiallyExecutedOrders: 1,
      intentOrderCount: 6,
      filledIntents: 3,
      cancelRatio: 0.4,
      ordersPerFilledIntent: 2,
      replaceChurnRatio: 1,
    },
  })
  expect(result.executionQuality?.summary.avgLimitPriceImprovementBps).toBeCloseTo(
    (2 * 1.5 + 1 * 4.5 + 1 * 2.0) / 4,
    10,
  )
  expect(result.executionQuality?.summary.avgReferenceSlippageBps).toBeCloseTo((2 * -0.5 + 1 * 1.0) / 3, 10)
  expect(result.executionQuality?.summary.avgFillFeeBps).toBeCloseTo(0.2, 10)
  expect(result.executionQuality?.byStrategySymbol).toHaveLength(2)
  expect(result.executionQuality?.byStrategySymbol[0]).toMatchObject({
    strategyName: 'jev',
    symbol: 'QQQ',
    sessions: 2,
    fillCount: 3,
    totalNotionalMicros: '30000000000',
    cancelRatio: 0.5,
  })
  expect(result.executionQuality?.byStrategySymbol[1]).toMatchObject({
    strategyName: 'jev',
    symbol: 'SMH',
    sessions: 1,
    fillCount: 1,
    avgReferenceSlippageBps: null,
    cancelRatio: 0,
  })
  expect(renderScorecardMarkdown(result)).toContain('Execution quality (2/30 sessions): 4 fills')

  // Verify benchmark-notional weighting when fill sizes differ dramatically ($100 @ 100bp vs $10,000 @ 0bp).
  const unequal = score({
    intraday: [],
    macroCore: [],
    macroCanary: [],
    executionQuality: {
      windowSessions: 30,
      fillSlippage: [
        {
          sessionDate: '2026-01-05',
          symbol: 'QQQ',
          side: OrderSide.Buy,
          strategyName: 'jev',
          strategyParameterSchemaVersion: 'bayn.intraday-alpha-policy.v3',
          fillCount: 1,
          totalNotionalMicros: '100000000',
          totalFillFeeMicros: '0',
          limitBenchmarkFillCount: 1,
          limitPriceImprovementBps: 100,
          limitPriceImprovementMicros: 1_000_000,
          limitBenchmarkNotionalMicros: 100_000_000,
          referenceBenchmarkFillCount: 1,
          referenceSlippageBps: 100,
          referenceSlippageMicros: 1_000_000,
          referenceBenchmarkNotionalMicros: 100_000_000,
          fillFeeBps: 0,
        },
        {
          sessionDate: '2026-01-06',
          symbol: 'QQQ',
          side: OrderSide.Buy,
          strategyName: 'jev',
          strategyParameterSchemaVersion: 'bayn.intraday-alpha-policy.v3',
          fillCount: 1,
          totalNotionalMicros: '10000000000',
          totalFillFeeMicros: '0',
          limitBenchmarkFillCount: 1,
          limitPriceImprovementBps: 0,
          limitPriceImprovementMicros: 0,
          limitBenchmarkNotionalMicros: 10_000_000_000,
          referenceBenchmarkFillCount: 1,
          referenceSlippageBps: 0,
          referenceSlippageMicros: 0,
          referenceBenchmarkNotionalMicros: 10_000_000_000,
          fillFeeBps: 0,
        },
      ],
      orderChurn: [],
    },
  })
  expect(unequal.executionQuality?.summary.avgLimitPriceImprovementBps).toBeCloseTo(100 / 101, 10)
  expect(unequal.executionQuality?.summary.avgReferenceSlippageBps).toBeCloseTo(100 / 101, 10)
  expect(unequal.executionQuality?.byStrategySymbol[0]?.avgLimitPriceImprovementBps).toBeCloseTo(100 / 101, 10)
  expect(unequal.executionQuality?.byStrategySymbol[0]?.avgReferenceSlippageBps).toBeCloseTo(100 / 101, 10)
})

test('deduplicates multi-session filled intents using windowFilledIntents and avoids summing daily counts across sessions', () => {
  const multiSessionChurn = [
    {
      // Day 1: original order for intent_1 partially filled, then canceled/replaced.
      sessionDate: '2026-01-05',
      symbol: 'QQQ',
      strategyName: 'jev',
      strategyParameterSchemaVersion: 'bayn.intraday-alpha-policy.v3',
      orderCount: 1,
      filledOrders: 0,
      canceledOrders: 1,
      expiredOrders: 0,
      rejectedOrders: 0,
      partiallyExecutedOrders: 1,
      intentOrderCount: 1,
      filledIntents: 1,
      cancelRatio: 1,
      partialFillRate: 1,
      ordersPerFilledIntent: 1,
    },
    {
      // Day 2: replacement order for the SAME intent_1 filled on the next session.
      sessionDate: '2026-01-06',
      symbol: 'QQQ',
      strategyName: 'jev',
      strategyParameterSchemaVersion: 'bayn.intraday-alpha-policy.v3',
      orderCount: 1,
      filledOrders: 1,
      canceledOrders: 0,
      expiredOrders: 0,
      rejectedOrders: 0,
      partiallyExecutedOrders: 0,
      intentOrderCount: 1,
      filledIntents: 1,
      cancelRatio: 0,
      partialFillRate: 0,
      ordersPerFilledIntent: 1,
    },
  ]

  const deduplicated = score({
    intraday: [],
    macroCore: [],
    macroCanary: [],
    executionQuality: {
      windowSessions: 30,
      fillSlippage: [],
      orderChurn: multiSessionChurn,
      windowFilledIntents: {
        overall: 1,
        byStrategySymbol: [{ strategyName: 'jev', symbol: 'QQQ', filledIntents: 1 }],
      },
    },
  })
  expect(deduplicated.executionQuality?.observedSessions).toBe(2)
  expect(deduplicated.executionQuality?.summary).toMatchObject({
    orderCount: 2,
    intentOrderCount: 2,
    filledIntents: 1,
    ordersPerFilledIntent: 2,
    replaceChurnRatio: 1,
  })
  expect(deduplicated.executionQuality?.byStrategySymbol).toHaveLength(1)
  expect(deduplicated.executionQuality?.byStrategySymbol[0]).toMatchObject({
    strategyName: 'jev',
    symbol: 'QQQ',
    sessions: 2,
    intentOrderCount: 2,
    filledIntents: 1,
    ordersPerFilledIntent: 2,
    replaceChurnRatio: 1,
  })

  // Without windowFilledIntents across >1 observed sessions, do NOT silently sum daily distinct counts.
  const withoutWindowCounts = score({
    intraday: [],
    macroCore: [],
    macroCanary: [],
    executionQuality: {
      windowSessions: 30,
      fillSlippage: [],
      orderChurn: multiSessionChurn,
    },
  })
  expect(withoutWindowCounts.executionQuality?.summary).toMatchObject({
    intentOrderCount: 2,
    filledIntents: null,
    ordersPerFilledIntent: null,
    replaceChurnRatio: null,
  })
  expect(withoutWindowCounts.executionQuality?.byStrategySymbol[0]).toMatchObject({
    intentOrderCount: 2,
    filledIntents: null,
    ordersPerFilledIntent: null,
    replaceChurnRatio: null,
  })

  // Single-session inputs cleanly fall back to the session's filledIntents when windowFilledIntents is absent.
  const singleSession = score({
    intraday: [],
    macroCore: [],
    macroCanary: [],
    executionQuality: {
      windowSessions: 30,
      fillSlippage: [],
      orderChurn: [multiSessionChurn[0]],
    },
  })
  expect(singleSession.executionQuality?.observedSessions).toBe(1)
  expect(singleSession.executionQuality?.summary).toMatchObject({
    intentOrderCount: 1,
    filledIntents: 1,
    ordersPerFilledIntent: 1,
    replaceChurnRatio: 0,
  })
  expect(singleSession.executionQuality?.byStrategySymbol[0]).toMatchObject({
    intentOrderCount: 1,
    filledIntents: 1,
    ordersPerFilledIntent: 1,
    replaceChurnRatio: 0,
  })

  // Duplicate (strategyName, symbol) entries in windowFilledIntents are rejected by schema validation.
  expect(
    Result.isFailure(
      buildScorecard({
        intraday: [],
        macroCore: [],
        macroCanary: [],
        executionQuality: {
          windowSessions: 30,
          fillSlippage: [],
          orderChurn: multiSessionChurn,
          windowFilledIntents: {
            overall: 1,
            byStrategySymbol: [
              { strategyName: 'jev', symbol: 'QQQ', filledIntents: 1 },
              { strategyName: 'jev', symbol: 'QQQ', filledIntents: 1 },
            ],
          },
        },
      }),
    ),
  ).toBe(true)
})

test('CLI --macro-v3-dir handles a missing directory gracefully and loads valid Macro V3 receipts when present', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bayn-scorecard-v3-cli-'))
  try {
    const bundle = campaign(1)
    const intraday = join(root, 'intraday')
    const macroCore = join(root, 'macro-core')
    const macroCanary = join(root, 'macro-canary')
    const missingV3Dir = join(root, 'macro-v3-missing')
    const presentV3Dir = join(root, 'macro-v3-present')
    await Promise.all([intraday, macroCore, macroCanary, presentV3Dir].map((directory) => mkdir(directory)))
    const v3 = macroV3Receipt(calendar[0].date, '2025-12-31')
    await Promise.all([
      writeFile(join(intraday, 'sessions.json'), JSON.stringify(bundle.intraday)),
      writeFile(join(macroCore, 'sessions.json'), JSON.stringify(bundle.macroCore)),
      writeFile(join(macroCanary, 'sessions.json'), JSON.stringify(bundle.macroCanary)),
      writeFile(join(presentV3Dir, 'latest.json'), JSON.stringify(v3)),
    ])
    const run = (argv: string[]) =>
      Effect.runPromise(
        runScorecard(argv).pipe(
          // @effect-diagnostics-next-line strictEffectProvide:off -- test runtime boundary
          Effect.provide(NodeFileSystem.layer),
          Effect.result,
        ),
      )

    const outMissing = join(root, 'out-missing.json')
    expect(
      Result.isSuccess(
        await run([
          '--intraday-dir',
          intraday,
          '--macro-core-dir',
          macroCore,
          '--macro-canary-dir',
          macroCanary,
          '--macro-v3-dir',
          missingV3Dir,
          '--format',
          'json',
          '--output',
          outMissing,
        ]),
      ),
    ).toBe(true)
    expect(JSON.parse(await readFile(outMissing, 'utf8')).macroV3).toMatchObject({ freshness: 'missing', latest: null })

    const outPresent = join(root, 'out-present.json')
    expect(
      Result.isSuccess(
        await run([
          '--intraday-dir',
          intraday,
          '--macro-core-dir',
          macroCore,
          '--macro-canary-dir',
          macroCanary,
          '--macro-v3-dir',
          presentV3Dir,
          '--format',
          'json',
          '--output',
          outPresent,
        ]),
      ),
    ).toBe(true)
    expect(JSON.parse(await readFile(outPresent, 'utf8')).macroV3).toMatchObject({
      freshness: 'fresh',
      freshSessions: 1,
      latest: { profile: 'V3', planSha256: v3.planSha256 },
    })
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

test('classifies transient standby startup connection errors separately from SQL and permission errors', () => {
  expect(isTransientConnectionCause({ cause: { code: 'ECONNREFUSED' } })).toBe(true)
  expect(isTransientConnectionCause({ reason: { error: { message: 'connect ETIMEDOUT 10.244.5.220:5432' } } })).toBe(
    true,
  )
  expect(isTransientConnectionCause({ code: 'EHOSTUNREACH' })).toBe(true)
  expect(isTransientConnectionCause({ code: '57014', message: 'canceling statement due to statement timeout' })).toBe(
    false,
  )
  expect(isTransientConnectionCause({ code: '42501', message: 'permission denied for view' })).toBe(false)
  expect(isTransientConnectionCause(null)).toBe(false)
})

const equityKTrancheReceipt = (
  sessionDate: string,
  overrides: Partial<Omit<EquityKTrancheShadowReceipt, 'planSha256'>> = {},
): EquityKTrancheShadowReceipt => {
  const { mode = Mode.Shadow, timestamp = at(sessionDate, '21:15:00'), ...rest } = overrides
  const material = {
    schemaVersion: equityKTrancheShadowReceiptSchemaVersion,
    authority: 'OBSERVE' as const,
    zeroCrypto: true as const,
    sealedHoldoutLooks: 0 as const,
    experimentId: 'ALPHA-58',
    profile: EquityKTrancheProfile.ResTugXbrlMacroOrthogonalK4,
    policyHash: digest,
    inputSha256: digest,
    sessionDate,
    sessionIndex: 12,
    trancheState: 'STEADY_K4' as const,
    priorTrancheCount: 3,
    targetTrancheCount: 4,
    capitalBudgetCents: 250_000,
    grossNotionalMicros: '2500000000',
    netNotionalMicros: '0',
    longCount: 4,
    shortCount: 4,
    audit: {
      gross: 1,
      forecastVol: 0.1,
      maxDiagonalShare: 0.08,
      dollarResidual: 0,
      sectorBetaResidual: 0,
      maxSectorNet: 0.04,
      spyBetaResidual: 0,
      macroBetaResidual: 0,
      activeNames: 8,
      trancheCount: 4,
    },
    currentTranche: [0.125, -0.125],
    targets: [
      { symbol: 'AAPL', side: 'LONG' as const, weight: 0.125, targetNotionalMicros: '312500000' },
      { symbol: 'MSFT', side: 'SHORT' as const, weight: -0.125, targetNotionalMicros: '-312500000' },
    ],
    ...rest,
  }
  return {
    ...material,
    mode,
    timestamp,
    planSha256: hash(material),
  }
}

test('whole shares expose a dollar imbalance even in a neutral shadow', () => {
  const bundle = campaign(1)
  const date = calendar[0].date
  const leg = (symbol: string, side: 'LONG' | 'SHORT', markUsd?: number) => {
    const sign = side === 'LONG' ? 1 : -1
    return {
      symbol,
      side,
      weight: sign / 4,
      targetNotionalMicros: String(sign * 625_000_000),
      ...(markUsd === undefined ? {} : { markUsd, targetShares: (sign * 625) / markUsd }),
    }
  }
  const build = (lastMark?: number) => {
    const receipt = equityKTrancheReceipt(date, {
      longCount: 2,
      shortCount: 2,
      targets: [
        leg('AAPL', 'LONG', 250),
        leg('AVGO', 'LONG', 625),
        leg('MSFT', 'SHORT', 500),
        leg('COST', 'SHORT', lastMark),
      ],
    })
    return score({ ...bundle, equityKTranche: [receipt] })
  }
  const report = build(1250)
  const wholeShares = {
    longCount: 2,
    shortCount: 1,
    droppedCount: 1,
    fractionalShortCount: 2,
    grossNotionalMicros: '1625000000',
    netNotionalMicros: '625000000',
  }
  expect(report.equityKTranche?.latest?.wholeShares).toEqual(wholeShares)
  expect(report.sessions.find((r) => r.date === date)?.equityKTranche?.wholeShares).toEqual(wholeShares)
  expect(report.equityKTranche?.latest?.netNotionalMicros).toBe('0')
  expect(report.QUALIFICATION_GATE).toEqual(score(bundle).QUALIFICATION_GATE)
  expect(renderScorecardMarkdown(report)).toContain(
    'Whole shares at the supplied marks would leave 2L/1S, gross $1625.00, net $625.00.',
  )
  expect(build().equityKTranche?.latest?.wholeShares).toBeNull()
  expect(build(-1250).equityKTranche?.latest?.wholeShares).toBeNull()
  expect(build(156.25).equityKTranche?.latest?.wholeShares?.fractionalShortCount).toBe(1)
})

test('wires verified equity-ktranche shadow receipts into scorecard JSON and Markdown without changing QUALIFICATION_GATE', () => {
  const bundle = campaign(1)
  const date = calendar[0].date
  const next = calendar[1].date

  const omitted = score(bundle)
  expect(omitted.equityKTranche).toBeNull()
  expect(renderScorecardMarkdown(omitted)).not.toContain('Equity K-tranche shadow')

  const missing = score({ ...bundle, equityKTranche: [] })
  expect(missing.equityKTranche).toEqual({
    freshness: 'missing',
    freshSessions: 0,
    staleReceipts: 0,
    latestSessionDate: null,
    latestTimestamp: null,
    latest: null,
  })

  const warmup = equityKTrancheReceipt(date, {
    trancheState: 'WARMUP',
    priorTrancheCount: 1,
    sessionIndex: 4,
    timestamp: at(date, '21:15:00'),
  })
  const steady = equityKTrancheReceipt(next, {
    trancheState: 'STEADY_K4',
    priorTrancheCount: 3,
    sessionIndex: 12,
    timestamp: at(next, '21:15:00'),
  })

  const withShadow = score({ ...bundle, equityKTranche: [warmup, steady] })
  expect(withShadow.QUALIFICATION_GATE).toBe(omitted.QUALIFICATION_GATE)
  expect(withShadow.equityKTranche).toMatchObject({
    freshness: 'fresh',
    freshSessions: 2,
    staleReceipts: 0,
    latestSessionDate: next,
    latest: {
      experimentId: 'ALPHA-58',
      trancheState: 'STEADY_K4',
      priorTrancheCount: 3,
      targetTrancheCount: 4,
      targetCount: 2,
      planSha256: steady.planSha256,
    },
  })
  expect(withShadow.sessions.find((row) => row.date === date)?.equityKTranche?.trancheState).toBe('WARMUP')
  expect(withShadow.sessions.find((row) => row.date === next)?.equityKTranche?.trancheState).toBe('STEADY_K4')
  expect(renderScorecardMarkdown(withShadow)).toContain(
    `- Equity K-tranche shadow (fresh, ALPHA-58, ${next}, 4/4 tranches) · $2500.00 budget · 4L/4S · $2500.00 gross · $0.00 net`,
  )

  // Daily scope treats prior-day receipts as stale without failing.
  const scope = { intradayAccountId: 'PA-INTRADAY', date: next, strategyProtocol: null }
  const dailyStale = Result.getOrThrow(
    buildScorecard({ intraday: [bundle.intraday[0]], macroCore: [], macroCanary: [], equityKTranche: [warmup] }, scope),
  )
  expect(dailyStale.equityKTranche).toEqual({
    freshness: 'stale',
    freshSessions: 0,
    staleReceipts: 1,
    latestSessionDate: date,
    latestTimestamp: warmup.timestamp,
    latest: null,
  })
  expect(renderScorecardMarkdown(dailyStale)).toContain(
    '- Equity K-tranche shadow: stale (fresh sessions: 0, stale receipts: 1).',
  )

  // Daily scope also treats a receipt regenerated today for an older sessionDate as stale.
  const regeneratedOlderSession = equityKTrancheReceipt(date, {
    trancheState: 'WARMUP',
    priorTrancheCount: 1,
    sessionIndex: 4,
    timestamp: at(next, '21:15:00'),
  })
  const dailyRegeneratedStale = Result.getOrThrow(
    buildScorecard(
      {
        intraday: [bundle.intraday[0]],
        macroCore: [],
        macroCanary: [],
        equityKTranche: [regeneratedOlderSession],
      },
      scope,
    ),
  )
  expect(dailyRegeneratedStale.equityKTranche).toEqual({
    freshness: 'stale',
    freshSessions: 0,
    staleReceipts: 1,
    latestSessionDate: date,
    latestTimestamp: regeneratedOlderSession.timestamp,
    latest: null,
  })

  // Tampered planSha256 fails closed.
  expect(
    Result.isFailure(
      buildScorecard({
        ...bundle,
        equityKTranche: [{ ...steady, capitalBudgetCents: 999_999 }],
      }),
    ),
  ).toBe(true)

  // Malformed timestamp fails closed.
  expect(
    Result.isFailure(
      buildScorecard({
        ...bundle,
        equityKTranche: [equityKTrancheReceipt(date, { timestamp: 'not-a-timestamp' })],
      }),
    ),
  ).toBe(true)

  // Duplicate sessionDate fails closed.
  expect(
    Result.isFailure(
      buildScorecard({
        ...bundle,
        equityKTranche: [warmup, equityKTrancheReceipt(date, { sessionIndex: 5 })],
      }),
    ),
  ).toBe(true)
})

test('CLI --equity-ktranche-dir handles a missing directory gracefully and loads valid receipts when present', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bayn-scorecard-ktranche-cli-'))
  try {
    const bundle = campaign(1)
    const intraday = join(root, 'intraday')
    const macroCore = join(root, 'macro-core')
    const macroCanary = join(root, 'macro-canary')
    const missingDir = join(root, 'ktranche-missing')
    const presentDir = join(root, 'ktranche-present')
    await Promise.all([intraday, macroCore, macroCanary, presentDir].map((directory) => mkdir(directory)))
    const receipt = equityKTrancheReceipt(calendar[0].date)
    await Promise.all([
      writeFile(join(intraday, 'sessions.json'), JSON.stringify(bundle.intraday)),
      writeFile(join(macroCore, 'sessions.json'), JSON.stringify(bundle.macroCore)),
      writeFile(join(macroCanary, 'sessions.json'), JSON.stringify(bundle.macroCanary)),
      writeFile(join(presentDir, 'latest.json'), JSON.stringify(receipt)),
    ])
    const run = (argv: string[]) =>
      Effect.runPromise(
        runScorecard(argv).pipe(
          // @effect-diagnostics-next-line strictEffectProvide:off -- test runtime boundary
          Effect.provide(NodeFileSystem.layer),
          Effect.result,
        ),
      )

    const outMissing = join(root, 'out-missing.json')
    expect(
      Result.isSuccess(
        await run([
          '--intraday-dir',
          intraday,
          '--macro-core-dir',
          macroCore,
          '--macro-canary-dir',
          macroCanary,
          '--equity-ktranche-dir',
          missingDir,
          '--format',
          'json',
          '--output',
          outMissing,
        ]),
      ),
    ).toBe(true)
    expect(JSON.parse(await readFile(outMissing, 'utf8')).equityKTranche).toMatchObject({
      freshness: 'missing',
      latest: null,
    })

    const outPresent = join(root, 'out-present.json')
    expect(
      Result.isSuccess(
        await run([
          '--intraday-dir',
          intraday,
          '--macro-core-dir',
          macroCore,
          '--macro-canary-dir',
          macroCanary,
          '--equity-ktranche-dir',
          presentDir,
          '--format',
          'json',
          '--output',
          outPresent,
        ]),
      ),
    ).toBe(true)
    expect(JSON.parse(await readFile(outPresent, 'utf8')).equityKTranche).toMatchObject({
      freshness: 'fresh',
      freshSessions: 1,
      latest: { experimentId: 'ALPHA-58', trancheState: 'STEADY_K4', planSha256: receipt.planSha256 },
    })
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

test('bundled bayn-daily-scorecard executes only its own CLI entrypoint without imported import.meta.main side effects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bayn-scorecard-bundle-'))
  try {
    const cli = fileURLToPath(new URL('./bayn-daily-scorecard.ts', import.meta.url))
    const built = await Bun.build({ entrypoints: [cli], outdir: root, target: 'node' })
    expect(built.success).toBe(true)
    const bundle = join(root, 'bayn-daily-scorecard.js')

    const help = Bun.spawn([process.execPath, bundle, '--help'], { stdout: 'pipe', stderr: 'pipe' })
    const [helpCode, helpOut, helpErr] = await Promise.all([
      help.exited,
      new Response(help.stdout).text(),
      new Response(help.stderr).text(),
    ])
    expect(helpCode).toBe(0)
    expect(helpOut).toContain('bayn-daily-scorecard.ts')
    expect(helpOut).not.toContain('run-equity-ktranche-shadow')
    expect(helpErr).not.toContain('EquityKTrancheShadowError')

    const intraday = join(root, 'intraday')
    const macroCore = join(root, 'core')
    const macroCanary = join(root, 'canary')
    const output = join(root, 'scorecard.json')
    const bundleData = campaign(1)
    await Promise.all([intraday, macroCore, macroCanary].map((directory) => mkdir(directory)))
    await Promise.all([
      writeFile(join(intraday, 'sessions.json'), JSON.stringify(bundleData.intraday)),
      writeFile(join(macroCore, 'sessions.json'), JSON.stringify(bundleData.macroCore)),
      writeFile(join(macroCanary, 'sessions.json'), JSON.stringify(bundleData.macroCanary)),
    ])

    const child = Bun.spawn(
      [
        process.execPath,
        bundle,
        '--intraday-dir',
        intraday,
        '--macro-core-dir',
        macroCore,
        '--macro-canary-dir',
        macroCanary,
        '--format',
        'json',
        '--output',
        output,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    const [code, _stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(code).toBe(0)
    expect(stderr).not.toContain('EquityKTrancheShadowError')
    expect(JSON.parse(await readFile(output, 'utf8'))).toHaveProperty('QUALIFICATION_GATE')
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

test('PostgreSQL scorecards reject a runtime that cannot reproduce recorded chart bytes before connecting', async () => {
  const result = await Effect.runPromise(
    runScorecard(['--postgres', '--macro-core-dir', '/unused', '--macro-canary-dir', '/unused']).pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off -- test runtime boundary
      Effect.provide(
        Layer.merge(
          NodeFileSystem.layer,
          ConfigProvider.layer(ConfigProvider.fromUnknown({ BAYN_AUDIT_ACCOUNT_ID: coreAccount })),
        ),
      ),
      Effect.result,
    ),
  )
  expect(result).toMatchObject({ _tag: 'Failure', failure: { message: expect.stringContaining('Nix Node') } })
})

test('CLI --session requires --postgres and validates ISO dates', async () => {
  const run = (argv: string[]) =>
    Effect.runPromise(
      runScorecard(argv).pipe(
        // @effect-diagnostics-next-line strictEffectProvide:off -- test runtime boundary
        Effect.provide(Layer.merge(NodeFileSystem.layer, ConfigProvider.layer(ConfigProvider.fromUnknown({})))),
        Effect.result,
      ),
    )

  const withoutPostgres = await run([
    '--intraday-dir',
    '/tmp/intraday',
    '--session',
    '2026-12-10',
    '--macro-core-dir',
    '/tmp/core',
    '--macro-canary-dir',
    '/tmp/canary',
  ])
  expect(Result.isFailure(withoutPostgres)).toBe(true)
  if (Result.isFailure(withoutPostgres)) {
    expect(Redacted.value(withoutPostgres.failure.cause)).toEqual({ _tag: 'InvalidSessionOption' })
  }

  const invalidDate = await run([
    '--postgres',
    '--session',
    'not-a-date',
    '--macro-core-dir',
    '/tmp/core',
    '--macro-canary-dir',
    '/tmp/canary',
  ])
  expect(Result.isFailure(invalidDate)).toBe(true)
  if (Result.isFailure(invalidDate)) {
    expect(invalidDate.failure.message).toContain('--postgres [--session YYYY-MM-DD]')
  }

  const validPostgresSession = await run([
    '--postgres',
    '--session',
    '2026-12-10',
    '--macro-core-dir',
    '/tmp/core',
    '--macro-canary-dir',
    '/tmp/canary',
  ])
  expect(Result.isFailure(validPostgresSession)).toBe(true)
  if (Result.isFailure(validPostgresSession)) {
    expect(validPostgresSession.failure.message).toBe('Invalid PAPER audit account binding')
  }
})
