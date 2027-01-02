import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { NodeFileSystem } from '@effect/platform-node'
import { ConfigProvider, Effect, Layer, Redacted, Result, Schema } from 'effect'

import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import { canonicalHashV1Result } from '@/src/hash'
import { candidateJevProtocolV60OrderFlowIdentity } from '@/src/jev/protocol'
import { sipUniverse } from '@/src/market-data/sip/universe'
import { strictParseOptions } from '@/src/schemas'
import { IntradayAlphaPhase } from '@/src/strategy/intraday-alpha/constants'
import { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { decodeAuditInput, EntrySkipReason, type AuditEntry } from '@/tools/reports/live-profitability/evidence'
import { isTransientConnectionCause, runScorecard } from '@/tools/reports/scorecard/bayn-daily-scorecard'
import {
  jevProgramForHash,
  jevPrograms,
  rollingXenonProgram,
  xenonStrategyProtocols,
  xenonSystemOneProtocols,
  xenonV59Protocols,
  xenonV60Protocols,
} from '@/tools/reports/scorecard/jev-cohort'
import {
  buildScorecard,
  Gate,
  renderScorecardJson,
  renderScorecardMarkdown,
} from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { AuditReceipt } from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'

const digest = 'a'.repeat(64)
const intradayAccount = '11111111-1234-4234-8123-000000000001'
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
  fees?: { readonly postedFeeDebitMicros: string; readonly pendingFees: number },
) => {
  // Standard fixtures target settled net. Explicit settlement scenarios specify gross and fees separately.
  const postedFeeDebitMicros = fees?.postedFeeDebitMicros ?? '10000'
  const gross = fees === undefined ? (BigInt(pnl) + BigInt(postedFeeDebitMicros)).toString() : pnl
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
              ...(fees !== undefined && sleeve === 'JEV_V59' ? { xenonTag: 'F1_DIR_SEMI' } : {}),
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
              realizedMicros: gross,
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
          postedFeeDebitMicros,
          pendingFees: fees?.pendingFees ?? 0,
          missingFillEvents: 0,
          unverifiedDecisions: 0,
        },
      ],
    }),
  )
  return analyzeProfitability(input)
}

const dollars = (value: number) => BigInt(value) * 1_000_000n
const campaignFor = (selected: typeof calendar, intraday: ReturnType<typeof report>[]) => {
  return {
    intraday,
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
const campaign = (count = 20) => {
  const selected = calendar.slice(0, count)
  return campaignFor(
    selected,
    selected.map((day) => report(day)),
  )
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
    const result = Result.getOrThrow(
      buildScorecard({ intraday: [audit] }, { date: session.date, intradayAccountId: 'paper', strategyProtocol: null }),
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
  Result.getOrThrow(buildScorecard({ intraday: [audit] }, { ...jevScope, strategyProtocol }))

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
  expect(Result.isFailure(buildScorecard({ intraday: [current, retained] }))).toBe(true)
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
  expect(Result.isFailure(buildScorecard({ intraday: [v52Day, v50Day] }))).toBe(true)

  const v44Day = report(calendar[2], '14180000', 'JEV_V44', 'NVDA', 15)
  expect(Result.isFailure(buildScorecard({ intraday: [v44Day, v50Day] }))).toBe(true)
  const v44Mismatch = scoreJevDay(report(calendar[0], '14180000', 'JEV_V44', 'NVDA', 15), v50Protocol)
  expect(v44Mismatch.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(v44Mismatch.sessions[0].critical.join(' ')).toContain('Jev v50')

  const v41Day = report(calendar[3], '14180000', 'JEV_V41', 'NVDA', 15)
  expect(Result.isFailure(buildScorecard({ intraday: [v41Day, v50Day] }))).toBe(true)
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
  const local = score({ intraday: [jevDay()] })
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
  expect(Result.isFailure(buildScorecard({ intraday: [{ ...audit, sessions: [replaced] }] }))).toBe(true)
})

test('20 clean PAPER sessions pass exactly at 2.5 bp median', () => {
  const data = campaign(20)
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
    intradayPeakGrossMicros: dollars(30_000).toString(),
    sip: { gate: Gate.Incomplete },
  })
  expect(renderScorecardMarkdown(result)).toContain('QUALIFICATION_GATE: PASS')
})

test('reports true pooled median rather than the mean or a median of daily medians, and a rolling 20-session net', () => {
  const data = campaign(21)
  changeAudit(data, 0, (audit) => {
    audit.metrics.netRealizedMicros = '-3000000'
    audit.metrics.realizedMicros = '-2990000'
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
  const reordered = { ...data, intraday: data.intraday.toReversed() }
  expect(Result.getOrThrow(renderScorecardJson(score(reordered)))).toBe(Result.getOrThrow(renderScorecardJson(result)))
})

test('missing calendar days, proof, and raw samples cannot silently qualify', () => {
  const data = campaign()
  data.intraday.shift()
  data.qualification.proofs.splice(2, 1)
  changeAudit(data, 2, (audit) => Reflect.deleteProperty(audit.slippageGate, 'roundTripBps'))
  const result = score(data)
  expect(result.QUALIFICATION_GATE).toBe(Gate.Incomplete)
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

test('flags observed anomalies and intraday peak gross cap violations even with other gaps', () => {
  const data = campaign(1)
  data.qualification.proofs[0].intradayPeakGrossMicros = dollars(180_001).toString()
  changeAudit(data, 0, (audit) => {
    audit.metrics.gapThroughIncidents = 1
    audit.metrics.nonFlatEodPositions = 1
    audit.controller.noAdmissibleCut = 2
  })
  const result = score(data)
  expect(result.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(result.intraday).toMatchObject({ gapThroughCount: 1, noAdmissibleCutCount: 2, eodStrandedCount: 1 })
  expect(result.blockingReasons.join('\n')).toContain('Intraday peak gross exceeds $180,000')
  expect(result.blockingReasons.join('\n')).toContain('STOP_LIMIT_GAP_THROUGH')
  expect(result.blockingReasons.join('\n')).toContain('NO_ADMISSIBLE_CUT')
  expect(result.blockingReasons.join('\n')).toContain('NON_FLAT_EOD')
})

test('daily diagnostics reject qualification inputs', () => {
  const { intraday, qualification } = campaign(1)
  const scope = { date: calendar[0].date, intradayAccountId: intradayAccount, strategyProtocol: null }
  const result = Result.getOrThrow(buildScorecard({ intraday }, scope))
  expect(result.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(result.blockingReasons.join('\n')).toContain('not shared-account qualification evidence')
  expect(result.intraday.cumulativeNetMicros).toBe(intraday[0].sessions[0].metrics.netRealizedMicros)
  expect(Result.isFailure(buildScorecard({ intraday, qualification }, scope))).toBe(true)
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

test('rejects duplicate intraday audits and proof digest mismatches', () => {
  const data = campaign(1)
  expect(Result.isFailure(buildScorecard({ ...data, intraday: [...data.intraday, ...data.intraday] }))).toBe(true)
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
    intraday: [{ ...data.intraday[0], schemaVersion: 'secret-never-print' }],
  })
  if (Result.isSuccess(invalid)) throw new Error('expected schema error')
  expect(Redacted.value(invalid.failure.cause)).toHaveProperty('issue')
  expect(String(invalid.failure)).not.toContain('secret-never-print')
  expect(JSON.stringify(invalid.failure)).not.toContain('secret-never-print')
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
    const qualification = join(root, 'qualification.json')
    const output = join(root, 'scorecard.json')
    await mkdir(intraday)
    await Promise.all([
      writeFile(
        join(intraday, 'sessions.json'),
        JSON.stringify([{ ...bundle.intraday[0], sessions: bundle.intraday.flatMap((row) => row.sessions) }]),
      ),
      writeFile(qualification, JSON.stringify(bundle.qualification)),
    ])
    const args = ['--intraday-dir', intraday, '--qualification-file', qualification, '--output', output]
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

test('aggregates 0230 execution quality slippage and order churn overall, by strategy/symbol, and when views are empty', () => {
  const empty = score({
    intraday: [],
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
      postedFeeDebitMicros: null,
      postedCoinCostMicros: null,
      pendingPostedFeeCount: null,
      unverifiedFeeDateCount: null,
      observedFeeMicros: null,
      cryptoCashAccrualsUnverified: null,
      totalFeeMicros: null,
      avgTotalFeeBps: null,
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
    executionQuality: { windowSessions: 30, fillSlippage, orderChurn, windowFilledIntents },
  })
  const reordered = score({
    intraday: [],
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

  const unequal = score({
    intraday: [],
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

  const withoutWindowCounts = score({
    intraday: [],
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

  const singleSession = score({
    intraday: [],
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

  expect(
    Result.isFailure(
      buildScorecard({
        intraday: [],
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

test('includes session-level posted broker fees in execution quality totals and markdown even when fills.fee_micros is zero', () => {
  const fillSlippage = [
    {
      sessionDate: '2026-12-23',
      symbol: 'NVDA',
      side: OrderSide.Buy,
      strategyName: 'jev',
      strategyParameterSchemaVersion: 'bayn.jev.protocol.v59',
      fillCount: 19,
      totalNotionalMicros: '229771500000',
      totalFillFeeMicros: '0',
      limitBenchmarkFillCount: 19,
      limitPriceImprovementBps: 0.5,
      limitPriceImprovementMicros: 11_488_575,
      limitBenchmarkNotionalMicros: 229_771_500_000,
      referenceBenchmarkFillCount: 19,
      referenceSlippageBps: 0.2,
      referenceSlippageMicros: 4_595_430,
      referenceBenchmarkNotionalMicros: 229_771_500_000,
      fillFeeBps: 0,
    },
    {
      sessionDate: '2026-12-24',
      symbol: 'QQQ',
      side: OrderSide.Sell,
      strategyName: 'jev',
      strategyParameterSchemaVersion: 'bayn.jev.protocol.v59',
      fillCount: 9,
      totalNotionalMicros: '167549970000',
      totalFillFeeMicros: '0',
      limitBenchmarkFillCount: 9,
      limitPriceImprovementBps: 0,
      limitPriceImprovementMicros: 0,
      limitBenchmarkNotionalMicros: 167_549_970_000,
      referenceBenchmarkFillCount: 9,
      referenceSlippageBps: 0.1,
      referenceSlippageMicros: 1_675_499.7,
      referenceBenchmarkNotionalMicros: 167_549_970_000,
      fillFeeBps: 0,
    },
  ]
  const noCrypto = { postedCoinCostMicros: '0', cryptoFeeCount: 0 }
  const postedFees = [
    { sessionDate: '2026-12-23', postedFeeDebitMicros: '2390000', pendingFeeCount: 0, ...noCrypto },
    { sessionDate: '2026-12-24', postedFeeDebitMicros: '1730000', pendingFeeCount: 0, ...noCrypto },
  ]
  const result = score({
    intraday: [],
    executionQuality: { windowSessions: 30, fillSlippage, orderChurn: [], postedFees },
  })
  const reversed = score({
    intraday: [],
    executionQuality: {
      windowSessions: 30,
      fillSlippage,
      orderChurn: [],
      postedFees: postedFees.toReversed(),
    },
  })
  expect(Result.getOrThrow(renderScorecardJson(reversed))).toBe(Result.getOrThrow(renderScorecardJson(result)))
  expect(result.executionQuality?.summary).toMatchObject({
    totalFillFeeMicros: '0',
    avgFillFeeBps: 0,
    postedFeeDebitMicros: '4120000',
    pendingPostedFeeCount: 0,
    observedFeeMicros: '4120000',
    cryptoCashAccrualsUnverified: false,
    totalFeeMicros: '4120000',
  })
  expect(result.executionQuality?.summary.avgTotalFeeBps).toBeCloseTo((10_000 * 4_120_000) / 397_321_470_000, 10)
  expect(renderScorecardMarkdown(result)).toContain('avg fee 0.1037 bp (direct $0.00, posted $4.12)')

  // A daily receipt may cover only the latest day in the 30-session window.
  for (const partial of [postedFees.slice(1), [{ ...postedFees[0], postedFeeDebitMicros: '0' }, postedFees[1]]]) {
    const snapshot = score({
      intraday: [],
      executionQuality: { windowSessions: 30, fillSlippage, orderChurn: [], postedFees: partial },
    })
    expect(snapshot.executionQuality?.summary).toMatchObject({
      unverifiedFeeDateCount: 1,
      observedFeeMicros: '1730000',
      totalFeeMicros: null,
      avgTotalFeeBps: null,
    })
  }

  const combined = score({
    intraday: [],
    executionQuality: {
      windowSessions: 30,
      fillSlippage: [{ ...fillSlippage[0], totalFillFeeMicros: '1000000', fillFeeBps: 0.04352 }],
      orderChurn: [],
      postedFees: [
        { sessionDate: '2026-12-23', postedFeeDebitMicros: '2500000', pendingFeeCount: 2, ...noCrypto },
        { sessionDate: '2026-12-25', postedFeeDebitMicros: '-500000', pendingFeeCount: 0, ...noCrypto },
      ],
    },
  })
  expect(combined.executionQuality).toMatchObject({
    observedSessions: 1,
    firstSession: '2026-12-23',
    lastSession: '2026-12-23',
    summary: {
      totalFillFeeMicros: '1000000',
      postedFeeDebitMicros: '2000000',
      pendingPostedFeeCount: 2,
      unverifiedFeeDateCount: 1,
      avgTotalFeeBps: null,
      observedFeeMicros: '3000000',
      totalFeeMicros: null,
    },
  })
  expect(renderScorecardMarkdown(combined)).toContain(
    'fee rate unavailable (direct $1.00, posted $2.00, 2 pending, 1 unverified fee date)',
  )

  const missingSource = score({
    intraday: [],
    executionQuality: {
      windowSessions: 1,
      fillSlippage: [fillSlippage[0]],
      orderChurn: [],
      postedFees: [{ ...postedFees[0], cryptoFeeCount: null }],
    },
  })
  expect(missingSource.executionQuality?.summary).toMatchObject({
    unverifiedFeeDateCount: 1,
    observedFeeMicros: '2390000',
    totalFeeMicros: null,
    cryptoCashAccrualsUnverified: true,
    avgTotalFeeBps: null,
  })
  expect(renderScorecardMarkdown(missingSource)).toContain(
    'observed fees $2.39, fee rate unavailable (direct $0.00, posted $2.39, 1 unverified fee date, crypto cash accruals unverified)',
  )

  const mixed = (cryptoFeeCount: number) =>
    score({
      intraday: [],
      executionQuality: {
        windowSessions: 1,
        fillSlippage: [fillSlippage[0], { ...fillSlippage[0], symbol: 'BTC/USD' }],
        orderChurn: [],
        postedFees: [{ ...postedFees[0], cryptoFeeCount }],
      },
    }).executionQuality?.summary
  for (const count of [0, 18, 19]) {
    expect(mixed(count)).toMatchObject({
      observedFeeMicros: '2390000',
      unverifiedFeeDateCount: count === 19 ? 0 : 1,
      cryptoCashAccrualsUnverified: true,
      totalFeeMicros: null,
      avgTotalFeeBps: null,
    })
  }

  const oneSessionWithDelayedFee = score({
    intraday: [],
    executionQuality: {
      windowSessions: 1,
      fillSlippage: [{ ...fillSlippage[0], sessionDate: '2026-10-22' }],
      orderChurn: [
        {
          sessionDate: '2026-10-22',
          symbol: 'BTC/USD',
          strategyName: 'jev',
          strategyParameterSchemaVersion: 'bayn.jev.protocol.v59',
          orderCount: 2,
          filledOrders: 1,
          canceledOrders: 1,
          expiredOrders: 0,
          rejectedOrders: 0,
          partiallyExecutedOrders: 0,
          intentOrderCount: 2,
          filledIntents: 1,
          cancelRatio: 0.5,
          partialFillRate: 0,
          ordersPerFilledIntent: 2,
        },
      ],
      postedFees: [
        { sessionDate: '2026-10-22', postedFeeDebitMicros: '144240000', pendingFeeCount: 0, ...noCrypto },
        { sessionDate: '2026-10-23', postedFeeDebitMicros: '150390000', pendingFeeCount: 0, ...noCrypto },
      ],
    },
  })
  expect(oneSessionWithDelayedFee.executionQuality).toMatchObject({
    windowSessions: 1,
    observedSessions: 1,
    firstSession: '2026-10-22',
    lastSession: '2026-10-22',
    summary: {
      filledIntents: 1,
      ordersPerFilledIntent: 2,
      postedFeeDebitMicros: '294630000',
      observedFeeMicros: '294630000',
      totalFeeMicros: null,
      unverifiedFeeDateCount: 1,
      avgTotalFeeBps: null,
    },
  })
  expect(renderScorecardMarkdown(oneSessionWithDelayedFee)).toContain('Execution quality (1/1 sessions):')

  const legacy = score({
    intraday: [],
    executionQuality: { windowSessions: 30, fillSlippage, orderChurn: [] },
  })
  expect(legacy.executionQuality?.summary).toMatchObject({
    totalFillFeeMicros: '0',
    avgFillFeeBps: 0,
    postedFeeDebitMicros: null,
    pendingPostedFeeCount: null,
    totalFeeMicros: null,
    avgTotalFeeBps: null,
  })
  expect(renderScorecardMarkdown(legacy)).toContain('avg direct fill fee 0.0000 bp (posted fees unread)')

  expect(
    Result.isFailure(
      buildScorecard({
        intraday: [],
        executionQuality: {
          windowSessions: 30,
          fillSlippage: [],
          orderChurn: [],
          postedFees: [
            { sessionDate: '2026-12-23', postedFeeDebitMicros: '2390000', pendingFeeCount: 0, ...noCrypto },
            { sessionDate: '2026-12-23', postedFeeDebitMicros: '1730000', pendingFeeCount: 0, ...noCrypto },
          ],
        },
      }),
    ),
  ).toBe(true)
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
    expect(helpErr).toBe('')

    const intraday = join(root, 'intraday')
    const output = join(root, 'scorecard.json')
    const bundleData = campaign(1)
    await mkdir(intraday)
    await writeFile(join(intraday, 'sessions.json'), JSON.stringify(bundleData.intraday))

    const child = Bun.spawn(
      [process.execPath, bundle, '--intraday-dir', intraday, '--format', 'json', '--output', output],
      {
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [code, _stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(code).toBe(0)
    expect(stderr).toBe('')
    expect(JSON.parse(await readFile(output, 'utf8'))).toHaveProperty('QUALIFICATION_GATE')
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

test('PostgreSQL scorecards reject a runtime that cannot reproduce recorded chart bytes before connecting', async () => {
  const result = await Effect.runPromise(
    runScorecard(['--postgres']).pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off -- test runtime boundary
      Effect.provide(
        Layer.merge(
          NodeFileSystem.layer,
          ConfigProvider.layer(ConfigProvider.fromUnknown({ BAYN_AUDIT_ACCOUNT_ID: intradayAccount })),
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

  const withoutPostgres = await run(['--intraday-dir', '/tmp/intraday', '--session', '2026-12-10'])
  expect(Result.isFailure(withoutPostgres)).toBe(true)
  if (Result.isFailure(withoutPostgres)) {
    expect(Redacted.value(withoutPostgres.failure.cause)).toEqual({ _tag: 'InvalidSessionOption' })
  }

  const invalidDate = await run(['--postgres', '--session', 'not-a-date'])
  expect(Result.isFailure(invalidDate)).toBe(true)
  if (Result.isFailure(invalidDate)) {
    expect(invalidDate.failure.message).toContain('--postgres [--session YYYY-MM-DD]')
  }

  const validPostgresSession = await run(['--postgres', '--session', '2026-12-10'])
  expect(Result.isFailure(validPostgresSession)).toBe(true)
  if (Result.isFailure(validPostgresSession)) {
    expect(validPostgresSession.failure.message).toBe('Invalid PAPER audit account binding')
  }
})

test('JEV_V58 accepts multi-horizon Xenon v2d hold durations and rejects mismatched tag holds', () => {
  const v58Protocol = jevPrograms.JEV_V58.strategyProtocol
  const makeV58Audit = (holdMinutes: number, xenonTag?: 'F1_MEGA_HEDGE' | 'F3_W1B_ETF' | 'P2_MID_SEMI') => {
    const audit = report(calendar[0], '14180000', 'JEV_V58', 'NVDA', holdMinutes)
    const firstEntry = audit.sessions[0]!.entries[0]!
    if (xenonTag !== undefined) {
      audit.sessions[0]!.entries[0] = { ...firstEntry, xenonTag }
    }
    return audit
  }

  for (const [hold, tag] of [
    [119, 'F1_MEGA_HEDGE'],
    [90, 'F3_W1B_ETF'],
    [149, 'P2_MID_SEMI'],
    [119, undefined],
    [90, undefined],
    [149, undefined],
  ] as const) {
    const card = scoreJevDay(makeV58Audit(hold, tag), v58Protocol)
    expect(card.QUALIFICATION_GATE).toBe(Gate.Incomplete)
    expect(card.sessions[0]!.critical).toEqual([])
    expect(card.intraday.cumulativeNetMicros).toBe('14180000')
    expect(card.intraday.slippage).toMatchObject({ cohort: 'JEV_V58', strategyProtocol: v58Protocol })
    expect(card).toHaveProperty('xenonDiagnostics')
  }

  for (const [hold, tag] of [
    [45, undefined],
    [150, undefined],
    [149, 'F1_MEGA_HEDGE'],
    [119, 'F3_W1B_ETF'],
    [119, 'P2_MID_SEMI'],
  ] as const) {
    const card = scoreJevDay(makeV58Audit(hold, tag), v58Protocol)
    expect(card.QUALIFICATION_GATE).toBe(Gate.Fail)
    expect(card.sessions[0]!.critical.join(' ')).toContain('Jev v58')
  }
})

test('scorecard attaches and renders Xenon diagnostics markdown', () => {
  const v58Protocol = jevPrograms.JEV_V58.strategyProtocol
  const audit = report(calendar[0], '14180000', 'JEV_V58', 'NVDA', 119)
  audit.sessions[0]!.entries[0] = { ...audit.sessions[0]!.entries[0]!, xenonTag: 'F1_DIR_SEMI' }
  const { roundTrip: _rt, ...baseMetrics } = audit.sessions[0]!.metrics
  audit.sessions[0]!.byTag = [
    {
      tag: 'F1_DIR_SEMI',
      ...baseMetrics,
      roundTrip: { samples: 1, meanBps: 1, medianBps: 1 },
    },
  ]
  audit.sessions[0]!.skipAttribution = {
    totalSkipped: 1,
    byReason: { SHORT_BID_DEPTH: 1 },
    byTagAndReason: [
      { tag: 'F3_W1A_S', reason: EntrySkipReason.ShortBidDepth, count: 1, plannedNotionalMicros: '21000000000' },
    ],
    legs: [
      {
        id: 'skip-1',
        sleeve: 'JEV_V58',
        symbol: 'AMD',
        side: OrderSide.Sell,
        xenonTag: 'F3_W1A_S',
        reason: EntrySkipReason.ShortBidDepth,
        stage: 'PRE_SUBMIT',
        plannedNotionalMicros: '21000000000',
        barCloseAt: '2026-11-27T15:00:00.000Z',
        decidedAt: '2026-11-27T15:00:01.000Z',
        detail: 'Displayed bid depth below minimum',
      },
    ],
  }
  const card = Result.getOrThrow(buildScorecard({ intraday: [audit] }, { ...jevScope, strategyProtocol: v58Protocol }))
  expect('shadowComparison' in card).toBe(false)
  const md = renderScorecardMarkdown(card)
  expect(md).toContain('Xenon v2d per-tag attribution')
  expect(md).toContain('F1_DIR_SEMI')
  expect(md).toContain('SHORT_BID_DEPTH=1')

  // Retired shadowChallengers input must be rejected under strictParseOptions.
  expect(
    Result.isFailure(
      buildScorecard({ intraday: [audit], shadowChallengers: [] }, { ...jevScope, strategyProtocol: v58Protocol }),
    ),
  ).toBe(true)

  // Legacy JEV_V49 scorecard must NOT include xenonDiagnostics.
  const legacyCard = scoreJevDay(jevDay())
  expect('xenonDiagnostics' in legacyCard).toBe(false)
})

test('reports JEV_V59 Xenon diagnostics and binds its own protocol hash', () => {
  const v59Protocol = jevPrograms.JEV_V59.strategyProtocol
  const audit = report(calendar[0], '14180000', 'JEV_V59', 'NVDA', 119)
  const baseSession = audit.sessions[0]!
  const cleanSession = {
    ...baseSession,
    entries: [
      {
        ...baseSession.entries[0]!,
        xenonTag: 'F1_DIR_SEMI',
      },
    ],
    xenonAttribution: {
      byPhase: {
        openingBasket: {
          entries: 1,
          uniqueSignals: 1,
          filledEntries: 1,
          canceledZeroFillEntries: 0,
          expiredZeroFillEntries: 0,
          rejectedEntries: 0,
          fills: 2,
          grossRealizedMicros: '14180000',
          directFeesMicros: '0',
          tradedNotionalMicros: '200010000',
          unhedgedOpeningLegs: ['NVDA'],
        },
        morningOverlay: {
          entries: 0,
          uniqueSignals: 0,
          filledEntries: 0,
          canceledZeroFillEntries: 0,
          expiredZeroFillEntries: 0,
          rejectedEntries: 0,
          fills: 0,
          grossRealizedMicros: '0',
          directFeesMicros: '0',
          tradedNotionalMicros: '0',
        },
        rolling: {
          entries: 0,
          uniqueSignals: 0,
          filledEntries: 0,
          canceledZeroFillEntries: 0,
          expiredZeroFillEntries: 0,
          rejectedEntries: 0,
          fills: 0,
          grossRealizedMicros: '0',
          directFeesMicros: '0',
          tradedNotionalMicros: '0',
        },
      },
      concentration: {
        symbolsWithFills: 1,
        topSymbol: 'NVDA',
        topSymbolGrossMicros: '14180000',
        topSymbolShareOfGross: 1,
        grossExcludingTopSymbolMicros: '0',
        netExcludingTopSymbolMicros: '0',
      },
      fees: {
        directFeesMicros: '0',
        unallocatedPostedFeesMicros: '10000',
        pendingFees: 0,
        subScopeNetExcludesUnallocatedFees: true,
        feeSettlementStatus: 'SETTLED_POSTED_FEES',
        modeledSessionDateFeesMicros: '1000',
        modeledResumedTaf2027FeesMicros: '2000',
        grossMinusModeled2027FeesMicros: '14178000',
      },
      jevFilter: {
        rawEvaluations: 4,
        uniqueEvaluations: 3,
        byDecisionStatus: { PLANNED: 1, BLOCKED: 1, NO_TRADE: 1 },
        byPhase: { openingBasket: 3, morningOverlay: 0, rolling: 0 },
        usableAnswers: 3,
        unusableAnswers: 0,
        activePolicy: 'VETO_ONLY',
        activeAdmitted: 3,
        activeRejected: 0,
        activeRejectionsByReason: {},
        counterfactualConvictionAdmitted: 1,
        counterfactualConvictionRejected: 2,
        counterfactualConvictionRejectionsByReason: { BOTH_CORE_UNCERTAIN: 2 },
        basketDropped: 0,
        basketDroppedByReason: {},
      },
      cancellations: {
        submittedEntryOrders: 1,
        filledEntryOrders: 1,
        canceledZeroFillEntryOrders: 0,
        expiredZeroFillEntryOrders: 0,
        rejectedEntryOrders: 0,
        bySymbol: [{ symbol: 'NVDA', submitted: 1, filled: 1, canceledZeroFill: 0, expiredZeroFill: 0, rejected: 0 }],
      },
    },
  }
  const decodeReceipt = Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)
  const decodedReceipt = Result.getOrThrow(
    decodeReceipt({
      schemaVersion: 'bayn.live-profitability-audit.v4',
      sessions: [cleanSession],
    }),
  )
  // Retired shadow summaries and entry shadow fields must be strictly rejected.
  const retiredEntryFields: readonly Record<string, unknown>[] = [
    { p2SingleLegShadowSelected: true },
    { p2SingleLegShadowPolicyHash: 'a'.repeat(64) },
    { p2SingleLegShadowRevisitedFilledWindow: false },
    {
      evidenceDriftShadow: {
        candidateId: 'jev-v59-evidence-drift-p2-reversal.v1',
        policyHash: 'b'.repeat(64),
        comparisonHash: 'c'.repeat(64),
        admitted: true,
        rejectionKind: null,
        rejectedSymbol: null,
        observationAnchorKind: 'tight-quote-midpoint',
        pricingAnchorKind: 'tight-quote-midpoint',
        originatingSignalMinute: null,
      },
    },
  ]
  for (const field of retiredEntryFields) {
    expect(
      Result.isFailure(
        decodeReceipt({
          schemaVersion: 'bayn.live-profitability-audit.v4',
          sessions: [{ ...cleanSession, entries: [{ ...cleanSession.entries[0]!, ...field }] }],
        }),
      ),
    ).toBe(true)
  }
  const zeroArm = {
    computable: true,
    retainedEntries: 1,
    droppedEntries: 0,
    droppedFilledEntries: 0,
    droppedUnfilledEntries: 0,
    unattributedDroppedFilledEntries: 0,
    droppedSymbols: [],
    droppedActualGrossRealizedMicros: '0',
    avoidedLossGrossMicros: '0',
    foregoneGainGrossMicros: '0',
    counterfactualGrossRealizedMicros: '14180000',
    counterfactualGrossDeltaMicros: '0',
    directFeesSavedMicros: '0',
    counterfactualModeledSessionFeesMicros: '1000',
    modeledSessionFeesSavedMicros: '0',
    counterfactualModeled2027FeesMicros: '2000',
    modeled2027FeesSavedMicros: '0',
    counterfactualNetHoldingPostedFeesMicros: '14180000',
    counterfactualNetAfterModeledSessionFeesMicros: '14179000',
    counterfactualNetAfterModeled2027FeesMicros: '14178000',
    counterfactualGrossExcludingDominantWinnerMicros: '0',
    counterfactualGrossExcludingTopSymbolMicros: '0',
  }
  const zeroDeltas = {
    p2OverControl: '0',
    reentryOverControl: '0',
    jointOverControl: '0',
    jointOverP2: '0',
    jointOverReentry: '0',
  }
  expect(
    Result.isFailure(
      decodeReceipt({
        schemaVersion: 'bayn.live-profitability-audit.v4',
        sessions: [
          {
            ...cleanSession,
            evidenceDriftShadow: {
              basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY',
              candidateId: 'jev-v59-evidence-drift-p2-reversal.v1',
              policyHash: 'b'.repeat(64),
              eligibleEntries: 1,
              evaluatedEntries: 1,
              unevaluatedEligibleEntries: 0,
              matchRate: 1,
              admittedEntries: 1,
              rejectedEntries: 0,
              rejectedByKind: {},
              rejectedFilledEntries: 0,
              rejectedUnfilledEntries: 0,
              admittedUnfilledEntries: 0,
              unattributedRejectedFilledEntries: 0,
              missingAnchorEntries: 0,
              rejectedSymbols: [],
              actualGrossRealizedMicros: '14180000',
              rejectedActualGrossRealizedMicros: '0',
              matchedCounterfactualGrossRealizedMicros: '14180000',
              matchedCounterfactualGrossDeltaMicros: '0',
              matchedCounterfactualDirectFeesSavedMicros: '0',
              unallocatedSessionPostedFeesMicros: '0',
            },
          },
        ],
      }),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      decodeReceipt({
        schemaVersion: 'bayn.live-profitability-audit.v4',
        sessions: [
          {
            ...cleanSession,
            xenonAttribution: {
              ...cleanSession.xenonAttribution,
              p2SingleLegShadow: {
                basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY',
                policyHash: 'a'.repeat(64),
                evaluatedEntries: 1,
                unevaluatedV59Entries: 0,
                retainedEntries: 1,
                droppedEntries: 0,
                revisitedFilledWindowDroppedEntries: 0,
                revisitedFilledWindowEvaluations: 0,
                droppedFilledEntries: 0,
                unattributedDroppedFilledEntries: 0,
                droppedSymbols: [],
                actualGrossRealizedMicros: '14180000',
                droppedActualGrossRealizedMicros: '0',
                matchedCounterfactualGrossRealizedMicros: '14180000',
                matchedCounterfactualGrossDeltaMicros: '0',
                matchedCounterfactualDirectFeesSavedMicros: '0',
              },
            },
          },
        ],
      }),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      decodeReceipt({
        schemaVersion: 'bayn.live-profitability-audit.v4',
        sessions: [
          {
            ...cleanSession,
            xenonAttribution: {
              ...cleanSession.xenonAttribution,
              realizedPairShadow: {
                basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY',
                p2PolicyHash: 'a'.repeat(64),
                reentryPolicyHash: 'b'.repeat(64),
                evaluatedV59Entries: 1,
                missingDecidedAtEntries: 0,
                unevaluatedP2Entries: 0,
                nonCausalDecisionEntries: 0,
                priorSessionCarryPositions: 0,
                residualOpenPositions: 0,
                unattributedFills: 0,
                roundTripDerivationFailed: false,
                preventedReentryUnblockedEntries: 0,
                p2ReentryWindowInteractionEntries: 0,
                reentryRejectionByReason: {},
                dominantWinner: { entryId: 'e1', symbol: 'NVDA', grossRealizedMicros: '14180000' },
                actualGrossRealizedMicros: '14180000',
                controlModeledSessionNetMicros: '14179000',
                overlap: { entries: 0, filledEntries: 0, symbols: [], actualGrossRealizedMicros: '0' },
                p2Only: zeroArm,
                reentryOnly: zeroArm,
                joint: zeroArm,
                incrementalGrossDeltaMicros: zeroDeltas,
                incrementalModeledSessionNetDeltaMicros: zeroDeltas,
              },
            },
          },
        ],
      }),
    ),
  ).toBe(true)
  const card = Result.getOrThrow(
    buildScorecard({ intraday: [decodedReceipt] }, { ...jevScope, strategyProtocol: v59Protocol }),
  )
  expect(card.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(card.intraday.slippage).toEqual({
    cohort: 'JEV_V59',
    strategyProtocol: v59Protocol,
    samples: 1,
    medianBps: 1,
    meanBps: 1,
  })
  expect(card).toHaveProperty('xenonDiagnostics')
  const md = renderScorecardMarkdown(card)
  expect(md).toContain('Jev v59')
  expect(md).toContain('Xenon phase gross: Opening $14.18')
  expect(md).toContain('unhedged opening legs: 1')
  expect(md).toContain('Xenon matched Jev filter: 3 unique (4 raw)')
  expect(card.xenonDiagnostics?.attribution?.jevFilter?.activePolicy).toBe('VETO_ONLY')
  expect(md).toContain('active VETO_ONLY')
})

test('isolates the four v59 protocol hashes across the five-date live shape without misleading pooling', () => {
  const [morningHash, rollingHash, vetoHash, currentHash] = xenonV59Protocols as [string, string, string, string]
  const makeDate = (date: string) => ({
    date,
    openAt: at(date, '14:30:00.000000000'),
    closeAt: at(date, '21:00:00.000'),
  })
  const zeroFillDay = (date: string, protocolHash: string) => {
    const { openAt, closeAt } = makeDate(date)
    return analyzeProfitability(
      Result.getOrThrow(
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
              entries: [],
              orders: [],
              fills: [],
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
              strategyProtocolHashes: [protocolHash],
            },
          ],
        }),
      ),
    )
  }
  const tradedDay = (
    date: string,
    protocolHash: string,
    grossMicros: string,
    postedFeeMicros: string,
    pendingFees = 0,
  ) => {
    const base = report(makeDate(date), grossMicros, 'JEV_V59', 'NVDA', 119, {
      postedFeeDebitMicros: postedFeeMicros,
      pendingFees,
    })
    const s = base.sessions[0]!
    return {
      ...base,
      sessions: [
        {
          ...s,
          strategyProtocolHashes: [protocolHash],
        },
      ],
    }
  }

  const d21 = zeroFillDay('2026-12-21', morningHash)
  const d22 = zeroFillDay('2026-12-22', rollingHash)
  const d23 = tradedDay('2026-12-23', vetoHash, '671520000', '2390000')
  const d24 = tradedDay('2026-12-24', currentHash, '-567890000', '1730000')
  const d28 = tradedDay('2026-12-28', currentHash, '513060000', '3680000')
  const d29 = tradedDay('2026-12-29', currentHash, '-966840000', '0')
  const evening = Result.getOrThrow(buildScorecard({ intraday: [d23, d24, d28, d29] }))
  expect(evening.sessions.map((s) => s.netMicros)).toEqual(['669130000', '-569620000', '509380000', null])
  expect(evening.sessions.at(-1)).toMatchObject({
    trading: {
      grossRealizedMicros: '-966840000',
      directFeesMicros: '0',
      unallocatedPostedFeesMicros: '0',
      pendingFees: 0,
      feeSettlementStatus: 'AWAITING_POSTING',
    },
  })
  expect(evening.protocolCohorts?.[1]).toMatchObject({
    strategyProtocol: currentHash,
    grossRealizedMicros: '-1021670000',
    settledSessions: 2,
    settledNetMicros: '-60240000',
    feesMicros: null,
    netRealizedMicros: null,
  })
  expect(renderScorecardMarkdown(evening)).toContain('provisional')
  expect(renderScorecardMarkdown(evening)).toContain('-$966.84')

  const fiveDate = Result.getOrThrow(buildScorecard({ intraday: [d21, d22, d23, d24, d28] }))
  expect(fiveDate.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(fiveDate.intraday.cumulativeNetMicros).toBeNull()
  expect(fiveDate.intraday.rolling20NetMicros).toBeNull()
  expect(fiveDate.intraday.slippage).toEqual({
    samples: 0,
    meanBps: null,
    medianBps: null,
    cohort: 'JEV_V59',
    strategyProtocol: null,
  })
  expect('xenonDiagnostics' in fiveDate).toBe(false)
  expect(fiveDate.blockingReasons.some((r) => r.includes('4 distinct hashes'))).toBe(true)
  expect(fiveDate.sessions.map((s) => [s.date, s.netMicros, s.strategyProtocolHashes])).toEqual([
    ['2026-12-21', '0', [morningHash]],
    ['2026-12-22', '0', [rollingHash]],
    ['2026-12-23', '669130000', [vetoHash]],
    ['2026-12-24', '-569620000', [currentHash]],
    ['2026-12-28', '509380000', [currentHash]],
  ])
  expect(fiveDate.protocolCohorts).toHaveLength(4)
  expect(
    fiveDate.protocolCohorts?.map((c) => [c.strategyProtocol, c.sessions, c.zeroFillSessions, c.netRealizedMicros]),
  ).toEqual([
    [morningHash, 1, 1, '0'],
    [rollingHash, 1, 1, '0'],
    [vetoHash, 1, 0, '669130000'],
    [currentHash, 2, 0, '-60240000'],
  ])
  const md = renderScorecardMarkdown(fiveDate)
  expect(md).toContain('Protocol cohorts (isolated; trading net excludes operating/inference costs)')
  expect(md).toContain(currentHash.slice(0, 12))
  expect(md).toContain('-$60.24')

  const uniform = Result.getOrThrow(buildScorecard({ intraday: [d24, d28] }))
  expect(uniform.intraday.cumulativeNetMicros).toBe('-60240000')
  expect(uniform.intraday.slippage).toMatchObject({
    cohort: 'JEV_V59',
    strategyProtocol: currentHash,
    samples: 2,
  })
  expect(uniform.blockingReasons.some((r) => r.includes('strategy protocol is unverified'))).toBe(false)
  expect(uniform.protocolCohorts).toHaveLength(1)
  expect(uniform.protocolCohorts?.[0]).toMatchObject({
    strategyProtocol: currentHash,
    sessions: 2,
    zeroFillSessions: 0,
    netRealizedMicros: '-60240000',
  })

  // Pending fees never count as free or settled.
  const pendingDay = tradedDay('2026-12-28', currentHash, '513060000', '0', 1)
  const withPending = Result.getOrThrow(buildScorecard({ intraday: [d24, pendingDay] }))
  expect(withPending.protocolCohorts?.[0]).toMatchObject({
    strategyProtocol: currentHash,
    sessions: 2,
    settledSessions: 1,
    feesMicros: null,
    netRealizedMicros: null,
  })

  // Single zero-fill v59 day without daily scope binds its protocol hash instead of Pure-ETF v3.
  const singleZero = Result.getOrThrow(buildScorecard({ intraday: [d21] }))
  expect(singleZero.intraday.slippage).toMatchObject({
    cohort: 'JEV_V59',
    strategyProtocol: morningHash,
    samples: 0,
  })
  expect(singleZero.blockingReasons.some((r) => r.includes('Pure-ETF v3'))).toBe(false)

  // Daily scope on an intraday 2-hash cutover or mismatched hash returns Gate.Fail without crashing.
  const cutoverDay = {
    ...d24,
    sessions: [{ ...d24.sessions[0]!, strategyProtocolHashes: [morningHash, currentHash] }],
  }
  const dailyCutover = Result.getOrThrow(
    buildScorecard(
      { intraday: [cutoverDay] },
      { date: '2026-12-24', intradayAccountId: 'paper', strategyProtocol: null },
    ),
  )
  expect(dailyCutover.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(dailyCutover.sessions[0]?.netMicros).toBeNull()
  expect(dailyCutover.protocolCohorts?.[0]?.netRealizedMicros).toBeNull()
  expect(dailyCutover.intraday.cumulativeNetMicros).toBeNull()
  expect(dailyCutover.protocolCohorts?.[0]?.strategyProtocolHashes).toEqual([morningHash, currentHash])

  const dailyMismatch = Result.getOrThrow(
    buildScorecard(
      { intraday: [d23] },
      { date: '2026-12-23', intradayAccountId: 'paper', strategyProtocol: currentHash },
    ),
  )
  expect(dailyMismatch.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(dailyMismatch.sessions[0]?.netMicros).toBeNull()
  expect(dailyMismatch.sessions[0]?.critical.some((c) => c.includes('strategy protocol'))).toBe(true)

  // Cross-cohort hash mixing (v58 vs v59) still fails closed with MixedJevProtocols.
  const v58Base = report(makeDate('2026-12-22'), '10000000', 'JEV_V58', 'NVDA', 119)
  const v58Hashed = {
    ...v58Base,
    sessions: [{ ...v58Base.sessions[0]!, strategyProtocolHashes: [jevPrograms.JEV_V58.strategyProtocol] }],
  }
  const crossCohort = buildScorecard({ intraday: [v58Hashed, d23] })
  expect(Result.isFailure(crossCohort)).toBe(true)
  if (Result.isFailure(crossCohort)) {
    expect(Redacted.value(crossCohort.failure.cause)).toMatchObject({ _tag: 'MixedJevProtocols' })
  }

  // Receipt schema rejects empty or duplicate strategyProtocolHashes.
  const badEmpty = { ...d21, sessions: [{ ...d21.sessions[0]!, strategyProtocolHashes: [] }] }
  const badDup = { ...d21, sessions: [{ ...d21.sessions[0]!, strategyProtocolHashes: [morningHash, morningHash] }] }
  expect(Result.isFailure(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(badEmpty))).toBe(true)
  expect(Result.isFailure(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(badDup))).toBe(true)
})

test('a missing fee schedule cannot qualify a no-debit campaign, including legacy receipts', () => {
  const dates = calendar.slice(0, 20)
  const receipts = dates.map((day) =>
    report(day, '2000000', IntradayAlphaPhase.NoiseAreaTrend, 'QQQ', 120, {
      postedFeeDebitMicros: '0',
      pendingFees: 0,
    }),
  )
  for (const receipt of receipts) expect(receipt.sessions[0]!.evidence.feeSettlementStatus).toBe('UNVERIFIED_FEES')
  for (const legacy of [false, true]) {
    if (legacy) {
      for (const { sessions } of receipts) {
        Reflect.deleteProperty(sessions[0]!.evidence, 'feeSettlementStatus')
        Reflect.deleteProperty(sessions[0]!.evidence, 'modeledSessionDateFeesMicros')
      }
    }
    const card = score(campaignFor(dates, receipts))
    expect(card.QUALIFICATION_GATE).toBe(Gate.Incomplete)
    expect(card.cleanPaperSessions).toBe(0)
    expect(card.intraday.cumulativeNetMicros).toBeNull()
    expect(card.blockingReasons.some((reason) => reason.includes('no fee estimate'))).toBe(true)
  }
})

test('blocks scorecard qualification, Jev net, and execution quality fee totals when modeled session fees await posting', () => {
  const effectiveDays = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 10, i + 2)))
    .filter((row) => row.getUTCDay() > 0 && row.getUTCDay() < 6)
    .slice(0, 20)
    .map((row) => {
      const date = row.toISOString().slice(0, 10)
      return {
        date,
        openAt: at(date, '14:30:00.000000000'),
        closeAt: at(date, '21:00:00.000'),
      }
    })
  const makeCampaign = (postedFeeDebitMicros: string, pendingFees = 0, pnl = '2000000') =>
    campaignFor(
      effectiveDays,
      effectiveDays.map((day) =>
        report(day, pnl, IntradayAlphaPhase.NoiseAreaTrend, 'QQQ', 120, {
          postedFeeDebitMicros,
          pendingFees,
        }),
      ),
    )

  // Before posting: 20-session B0 campaign cannot return PASS.
  const b0Before = score(makeCampaign('0', 0))
  expect(b0Before.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(b0Before.cleanPaperSessions).toBe(0)
  expect(b0Before.sessions.every((row) => row.netMicros === null && row.riskAdjustedNetMicros === null)).toBe(true)
  expect(b0Before.intraday.cumulativeNetMicros).toBeNull()
  expect(b0Before.intraday.cumulativeRiskAdjustedNetMicros).toBeNull()
  expect(b0Before.intraday.rolling20NetMicros).toBeNull()
  expect(b0Before.blockingReasons.some((r) => r.includes('awaiting posting') && r.includes('modeled estimate'))).toBe(
    true,
  )

  // Unposted costs cannot erase an observed loss.
  const b0Loss = score(makeCampaign('0', 0, '-2000000'))
  expect(b0Loss.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(b0Loss.intraday.cumulativeNetMicros).toBeNull()

  // Partial posting remains Gate.Incomplete with Pending fees blocker.
  const b0Partial = score(makeCampaign('10000', 1))
  expect(b0Partial.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(b0Partial.intraday.cumulativeNetMicros).toBeNull()
  expect(b0Partial.blockingReasons.some((r) => r.includes('Pending fees: 1'))).toBe(true)

  // After actual posting: 20-session B0 campaign passes with exact ledger net (no double counting).
  const b0After = score(makeCampaign('10000', 0))
  expect(b0After.QUALIFICATION_GATE).toBe(Gate.Pass)
  expect(b0After.cleanPaperSessions).toBe(20)
  expect(b0After.intraday.cumulativeNetMicros).toBe((20n * 1_990_000n).toString())

  // Jev session before posting, partial posting, and after posting.
  const currentHash = xenonV59Protocols[3]!
  const jevDate = effectiveDays[0]!
  const makeJev = (postedFeeDebitMicros: string, pendingFees = 0) => {
    const base = report(jevDate, '14180000', 'JEV_V59', 'NVDA', 119, {
      postedFeeDebitMicros,
      pendingFees,
    })
    return {
      ...base,
      sessions: [{ ...base.sessions[0]!, strategyProtocolHashes: [currentHash] }],
    }
  }
  const jevScopeLocal = { date: jevDate.date, intradayAccountId: intradayAccount, strategyProtocol: currentHash }
  const jevBefore = Result.getOrThrow(buildScorecard({ intraday: [makeJev('0', 0)] }, jevScopeLocal))
  expect(jevBefore.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(jevBefore.sessions[0]?.netMicros).toBeNull()
  expect(jevBefore.intraday.cumulativeNetMicros).toBeNull()
  expect(jevBefore.protocolCohorts?.[0]).toMatchObject({
    settledSessions: 0,
    grossRealizedMicros: '14180000',
    feesMicros: null,
    netRealizedMicros: null,
  })
  const jevPartial = Result.getOrThrow(buildScorecard({ intraday: [makeJev('10000', 1)] }, jevScopeLocal))
  expect(jevPartial.sessions[0]?.netMicros).toBeNull()
  expect(jevPartial.protocolCohorts?.[0]).toMatchObject({
    settledSessions: 0,
    feesMicros: null,
    netRealizedMicros: null,
  })
  const jevAfter = Result.getOrThrow(buildScorecard({ intraday: [makeJev('10000', 0)] }, jevScopeLocal))
  expect(jevAfter.sessions[0]?.netMicros).toBe('14170000')
  expect(jevAfter.intraday.cumulativeNetMicros).toBe('14170000')
  expect(jevAfter.protocolCohorts?.[0]).toMatchObject({
    settledSessions: 1,
    grossRealizedMicros: '14180000',
    feesMicros: '10000',
    netRealizedMicros: '14170000',
  })

  // executionQuality paired with awaiting-posting audit withholds totalFeeMicros & avgTotalFeeBps.
  const fillRow = {
    sessionDate: jevDate.date,
    symbol: 'NVDA',
    side: OrderSide.Buy,
    strategyName: 'jev',
    strategyParameterSchemaVersion: 'bayn.jev.protocol.v59',
    fillCount: 2,
    totalNotionalMicros: '200010000',
    totalFillFeeMicros: '0',
    limitBenchmarkFillCount: 2,
    limitPriceImprovementBps: 0,
    limitPriceImprovementMicros: 0,
    limitBenchmarkNotionalMicros: 200_010_000,
    referenceBenchmarkFillCount: 2,
    referenceSlippageBps: 0,
    referenceSlippageMicros: 0,
    referenceBenchmarkNotionalMicros: 200_010_000,
    fillFeeBps: 0,
  }
  const withExecutionQuality = (postedFeeDebitMicros: string, receipt: unknown = makeJev(postedFeeDebitMicros)) =>
    Result.getOrThrow(
      buildScorecard(
        {
          intraday: [Result.getOrThrow(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(receipt))],
          executionQuality: {
            windowSessions: 30,
            fillSlippage: [fillRow],
            orderChurn: [],
            postedFees: [
              {
                sessionDate: jevDate.date,
                postedFeeDebitMicros,
                postedCoinCostMicros: '0',
                pendingFeeCount: 0,
                cryptoFeeCount: 0,
              },
            ],
          },
        },
        jevScopeLocal,
      ),
    )
  const eqBefore = withExecutionQuality('0')
  expect(eqBefore.executionQuality?.summary).toMatchObject({
    observedFeeMicros: '0',
    unverifiedFeeDateCount: 1,
    totalFeeMicros: null,
    avgTotalFeeBps: null,
  })
  const eqAfter = withExecutionQuality('10000')
  expect(eqAfter.executionQuality?.summary).toMatchObject({
    observedFeeMicros: '10000',
    unverifiedFeeDateCount: 0,
    totalFeeMicros: '10000',
  })
  expect(eqAfter.executionQuality?.summary.avgTotalFeeBps).not.toBeNull()

  // Retained pre-fix v4 receipt with legacy SETTLED_NO_POSTED_FEES + positive modeled fee still decodes and blocks.
  const legacyReceipt = makeJev('0', 0)
  const legacySession = legacyReceipt.sessions[0]!
  const {
    feeSettlementStatus: _status,
    modeledSessionDateFeesMicros: _modeled,
    ...legacyEvidence
  } = legacySession.evidence
  const attribution = legacySession.xenonAttribution!
  const preFixAudit = {
    ...legacyReceipt,
    sessions: [
      {
        ...legacySession,
        evidence: legacyEvidence,
        xenonAttribution: {
          ...attribution,
          fees: {
            ...attribution.fees,
            subScopeNetExcludesUnallocatedFees: false,
            feeSettlementStatus: 'SETTLED_NO_POSTED_FEES' as const,
          },
        },
      },
    ],
  }
  const decodedLegacy = Result.getOrThrow(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(preFixAudit))
  const legacyCard = Result.getOrThrow(buildScorecard({ intraday: [decodedLegacy] }, jevScopeLocal))
  expect(legacyCard.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(legacyCard.sessions[0]?.netMicros).toBeNull()
  expect(legacyCard.blockingReasons.some((r) => r.includes('awaiting posting'))).toBe(true)

  const incompleteSession = {
    ...legacySession,
    evidence: { ...legacySession.evidence, eodEvidence: false, feeSettlementStatus: 'UNSETTLED_EOD' as const },
    xenonAttribution: { ...attribution, fees: { ...attribution.fees, feeSettlementStatus: 'UNSETTLED_EOD' as const } },
  }
  for (const evidence of [incompleteSession.evidence, { ...legacyEvidence, eodEvidence: false }]) {
    const incomplete = withExecutionQuality('0', { ...legacyReceipt, sessions: [{ ...incompleteSession, evidence }] })
    expect(incomplete.blockingReasons.some((r) => r.includes('awaiting posting'))).toBe(false)
    expect(incomplete.QUALIFICATION_GATE).toBe(Gate.Incomplete)
    expect(incomplete.protocolCohorts?.[0]?.feesMicros).toBeNull()
    expect(incomplete.executionQuality?.summary.totalFeeMicros).toBeNull()
  }

  // Conflicting feeSettlementStatus between evidence and xenonAttribution triggers Gate.Fail.
  const conflictAudit = {
    ...preFixAudit,
    sessions: [
      {
        ...preFixAudit.sessions[0]!,
        evidence: {
          ...preFixAudit.sessions[0]!.evidence,
          feeSettlementStatus: 'AWAITING_POSTING' as const,
          modeledSessionDateFeesMicros: '10000',
        },
      },
    ],
  }
  const conflictCard = Result.getOrThrow(buildScorecard({ intraday: [conflictAudit] }, jevScopeLocal))
  expect(conflictCard.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(conflictCard.sessions[0]?.critical.some((c) => c.includes('Fee settlement status conflicts'))).toBe(true)

  // Strict schema rejects invalid feeSettlementStatus, negative modeled fee, or unknown evidence key.
  const badStatus = {
    ...legacyReceipt,
    sessions: [{ ...legacySession, evidence: { ...legacySession.evidence, feeSettlementStatus: 'BOGUS' } }],
  }
  const badNegative = {
    ...legacyReceipt,
    sessions: [{ ...legacySession, evidence: { ...legacySession.evidence, modeledSessionDateFeesMicros: '-1' } }],
  }
  const badExtra = {
    ...legacyReceipt,
    sessions: [{ ...legacySession, evidence: { ...legacySession.evidence, unknownKey: true } }],
  }
  for (const invalid of [badStatus, badNegative, badExtra]) {
    expect(Result.isFailure(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(invalid))).toBe(true)
  }
})

test('V60 does not settle a profitable session before the broker posts its fees', () => {
  const strategyProtocol = jevPrograms.JEV_V60.strategyProtocol
  const day = calendar[0]!
  for (const [postedFeeDebitMicros, pendingFees, expectedNet] of [
    ['0', 0, null],
    ['10000', 1, null],
    ['10000', 0, '14170000'],
  ] as const) {
    const receipt = report(day, '14180000', 'JEV_V60', 'NVDA', 119, { postedFeeDebitMicros, pendingFees })
    const audit = { ...receipt, sessions: [{ ...receipt.sessions[0]!, strategyProtocolHashes: [strategyProtocol] }] }
    const card = Result.getOrThrow(
      buildScorecard({ intraday: [audit] }, { date: day.date, intradayAccountId: intradayAccount, strategyProtocol }),
    )
    expect(card.sessions[0]?.netMicros).toBe(expectedNet)
    expect(card.intraday.cumulativeNetMicros).toBe(expectedNet)
    expect(card.protocolCohorts?.[0]).toMatchObject({
      cohort: 'JEV_V60',
      settledSessions: expectedNet === null ? 0 : 1,
      netRealizedMicros: expectedNet,
      feesMicros: expectedNet === null ? null : postedFeeDebitMicros,
    })
    if (expectedNet === null) expect(card.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  }
})

test('Jev does not credit an unpriced fee date or a partially posted charge, including retained receipts', () => {
  const date = '2029-01-02'
  const calendar = { date, openAt: at(date, '14:30:00.000'), closeAt: at(date, '21:00:00.000') }
  const strategyProtocol = jevPrograms.JEV_V59.strategyProtocol
  for (const [postedFeeDebitMicros, pendingFees, status, expected] of [
    ['0', 0, 'UNVERIFIED_FEES', null],
    ['5000', 1, 'PENDING', null],
    ['10000', 0, 'SETTLED_POSTED_FEES', '990000'],
  ] as const) {
    const receipt = report(calendar, '1000000', 'JEV_V59', 'NVDA', 119, { postedFeeDebitMicros, pendingFees })
    const { evidence } = receipt.sessions[0]!
    expect(evidence.modeledSessionDateFeesMicros).toBeNull()
    expect(evidence.feeSettlementStatus).toBe(status)
    const retained = structuredClone(receipt.sessions[0]!)
    Reflect.deleteProperty(retained.evidence, 'feeSettlementStatus')
    Reflect.deleteProperty(retained.evidence, 'modeledSessionDateFeesMicros')
    if (postedFeeDebitMicros === '0') retained.xenonAttribution!.fees.feeSettlementStatus = 'SETTLED_NO_POSTED_FEES'
    for (const source of [receipt.sessions[0]!, retained]) {
      const audit = { ...receipt, sessions: [{ ...source, strategyProtocolHashes: [strategyProtocol] }] }
      const card = Result.getOrThrow(buildScorecard({ intraday: [audit] }))
      expect(card.sessions[0]?.netMicros).toBe(expected)
      expect(card.protocolCohorts?.[0]?.netRealizedMicros).toBe(expected)
      expect(card.protocolCohorts?.[0]?.feesMicros).toBe(expected === null ? null : postedFeeDebitMicros)
    }
  }
})

test('keeps JEV_V60 and JEV_V59 Xenon cohorts strictly distinct across protocol lists and scorecards', () => {
  const v58Hash = jevPrograms.JEV_V58.strategyProtocol
  const v59Hash = jevPrograms.JEV_V59.strategyProtocol
  const v60Hash = jevPrograms.JEV_V60.strategyProtocol
  const v60OrderFlowHash = candidateJevProtocolV60OrderFlowIdentity.protocolHash
  const v61Hash = jevPrograms.JEV_V61.strategyProtocol

  expect(v60OrderFlowHash).not.toBe(v60Hash)
  expect(xenonV59Protocols).toHaveLength(4)
  expect(xenonV59Protocols).toContain(v59Hash)
  expect(xenonV59Protocols).not.toContain(v60Hash)
  expect(xenonV59Protocols).not.toContain(v60OrderFlowHash)
  expect(xenonV60Protocols).toEqual([v60Hash, v60OrderFlowHash, v61Hash])
  expect(xenonSystemOneProtocols).toEqual([...xenonV59Protocols, ...xenonV60Protocols])
  expect(xenonStrategyProtocols).toEqual([v58Hash, ...xenonSystemOneProtocols])
  expect(rollingXenonProgram(v60OrderFlowHash)?.strategyProtocol).toBe(v60OrderFlowHash)
  expect(jevProgramForHash(v60OrderFlowHash)?.cohort).toBe('JEV_V60')

  const makeDate = (date: string) => ({
    date,
    openAt: at(date, '14:30:00.000000000'),
    closeAt: at(date, '21:00:00.000'),
  })
  const makeSession = (
    date: string,
    cohort: 'JEV_V59' | 'JEV_V60',
    protocolHash: string,
    zeroEntry = false,
    grossMicros = '14180000',
    postedFeeDebitMicros = '0',
    pendingFees = 0,
  ) => {
    const base = report(
      makeDate(date),
      zeroEntry ? '0' : grossMicros,
      cohort,
      'NVDA',
      119,
      zeroEntry ? undefined : { postedFeeDebitMicros, pendingFees },
    )
    const s = base.sessions[0]!
    return {
      ...base,
      sessions: [
        {
          ...s,
          strategyProtocolHashes: [protocolHash],
          ...(zeroEntry
            ? {
                entries: [],
                bySleeve: [],
                bySymbol: [],
                metrics: {
                  ...s.metrics,
                  fills: 0,
                  entries: 0,
                  realizedMicros: '0',
                  directFeesMicros: '0',
                  unallocatedPostedFeesMicros: '0',
                  netRealizedMicros: '0',
                  tradedNotionalMicros: '0',
                  entryFillRate: null,
                  entryFullFillRate: null,
                  collarMissRate: null,
                  entryVsSignal: { samples: 0, meanBps: null, medianBps: null },
                  entryVsReference: { samples: 0, meanBps: null, medianBps: null },
                  entryVsLimit: { samples: 0, meanBps: null, medianBps: null },
                  roundTrip: { samples: 0, meanBps: null, medianBps: null },
                  unmeasuredRoundTrips: 0,
                },
              }
            : {}),
        },
      ],
    }
  }

  for (const [cohort, protocolHash, zeroEntry] of [
    ['JEV_V60', v60Hash, false],
    ['JEV_V60', v60Hash, true],
    ['JEV_V60', v60OrderFlowHash, false],
    ['JEV_V60', v60OrderFlowHash, true],
    ['JEV_V59', v59Hash, false],
  ] as const) {
    const card = Result.getOrThrow(
      buildScorecard({ intraday: [makeSession('2026-12-29', cohort, protocolHash, zeroEntry)] }),
    )
    expect(card.intraday.slippage).toMatchObject({ cohort, strategyProtocol: protocolHash })
    expect(card).toHaveProperty('xenonDiagnostics')
    expect(card.protocolCohorts).toHaveLength(1)
    expect(card.protocolCohorts?.[0]).toMatchObject({ cohort, strategyProtocol: protocolHash })
  }

  // Uniform multi-day order-flow V60 sessions accumulate exact net after posted fees.
  const flowDay1 = makeSession('2026-12-30', 'JEV_V60', v60OrderFlowHash, false, '20000000', '250000')
  const flowDay2 = makeSession('2026-12-31', 'JEV_V60', v60OrderFlowHash, false, '-5000000', '150000')
  const uniformFlow = Result.getOrThrow(buildScorecard({ intraday: [flowDay1, flowDay2] }))
  expect(uniformFlow.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(uniformFlow.intraday.cumulativeNetMicros).toBe('14600000')
  expect(uniformFlow.intraday.slippage).toMatchObject({
    cohort: 'JEV_V60',
    strategyProtocol: v60OrderFlowHash,
    samples: 2,
  })
  expect(uniformFlow).toHaveProperty('xenonDiagnostics')
  expect(uniformFlow.protocolCohorts).toHaveLength(1)
  expect(uniformFlow.protocolCohorts?.[0]).toMatchObject({
    cohort: 'JEV_V60',
    strategyProtocol: v60OrderFlowHash,
    sessions: 2,
    zeroFillSessions: 0,
    settledSessions: 2,
    grossRealizedMicros: '15000000',
    feesMicros: '400000',
    netRealizedMicros: '14600000',
  })

  // Cutover mixing base V60 and order-flow V60 never merges distinct cohorts.
  const baseV60Day = makeSession('2026-12-29', 'JEV_V60', v60Hash, false, '10000000', '100000')
  const cutover = Result.getOrThrow(buildScorecard({ intraday: [baseV60Day, flowDay1] }))
  expect(cutover.QUALIFICATION_GATE).toBe(Gate.Incomplete)
  expect(cutover.intraday.cumulativeNetMicros).toBeNull()
  expect(cutover.intraday.rolling20NetMicros).toBeNull()
  expect(cutover.intraday.slippage).toEqual({
    samples: 0,
    meanBps: null,
    medianBps: null,
    cohort: 'JEV_V60',
    strategyProtocol: null,
  })
  expect('xenonDiagnostics' in cutover).toBe(false)
  expect(cutover.blockingReasons.some((r) => r.includes('2 distinct hashes'))).toBe(true)
  expect(cutover.protocolCohorts).toHaveLength(2)
  expect(
    cutover.protocolCohorts?.map((c) => [
      c.cohort,
      c.strategyProtocol,
      c.sessions,
      c.grossRealizedMicros,
      c.feesMicros,
      c.netRealizedMicros,
    ]),
  ).toEqual([
    ['JEV_V60', v60Hash, 1, '10000000', '100000', '9900000'],
    ['JEV_V60', v60OrderFlowHash, 1, '20000000', '250000', '19750000'],
  ])

  // Unverified / awaiting-posting / pending fees on order-flow V60 never count as zero or settled.
  for (const [date, posted, pending, status, expected] of [
    ['2026-12-30', '0', 0, 'AWAITING_POSTING', null],
    ['2029-01-02', '0', 0, 'UNVERIFIED_FEES', null],
    ['2026-12-30', '5000', 1, 'PENDING', null],
    ['2026-12-30', '10000', 0, 'SETTLED_POSTED_FEES', '990000'],
  ] as const) {
    const feeDay = makeSession(date, 'JEV_V60', v60OrderFlowHash, false, '1000000', posted, pending)
    expect(feeDay.sessions[0]!.evidence.feeSettlementStatus).toBe(status)
    const feeCard = Result.getOrThrow(buildScorecard({ intraday: [feeDay] }))
    expect(feeCard.sessions[0]?.netMicros).toBe(expected)
    expect(feeCard.protocolCohorts?.[0]?.feesMicros).toBe(expected === null ? null : posted)
    expect(feeCard.protocolCohorts?.[0]?.netRealizedMicros).toBe(expected)
  }

  // Daily scope mismatch and intra-session two-V60-hash cutover fail closed.
  const mismatch = Result.getOrThrow(
    buildScorecard(
      { intraday: [flowDay1] },
      { date: '2026-12-30', intradayAccountId: 'paper', strategyProtocol: v60Hash },
    ),
  )
  expect(mismatch.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(mismatch.sessions[0]?.netMicros).toBeNull()

  const reverseMismatch = Result.getOrThrow(
    buildScorecard(
      { intraday: [baseV60Day] },
      { date: '2026-12-29', intradayAccountId: 'paper', strategyProtocol: v60OrderFlowHash },
    ),
  )
  expect(reverseMismatch.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(reverseMismatch.sessions[0]?.netMicros).toBeNull()

  const intraSessionCutover = {
    ...flowDay1,
    sessions: [{ ...flowDay1.sessions[0]!, strategyProtocolHashes: [v60Hash, v60OrderFlowHash] }],
  }
  const dailyIntra = Result.getOrThrow(
    buildScorecard(
      { intraday: [intraSessionCutover] },
      { date: '2026-12-30', intradayAccountId: 'paper', strategyProtocol: v60OrderFlowHash },
    ),
  )
  expect(dailyIntra.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(dailyIntra.sessions[0]?.netMicros).toBeNull()

  const unknownHash = Result.getOrThrow(
    buildScorecard(
      { intraday: [makeSession('2026-12-30', 'JEV_V60', 'f'.repeat(64), false, '1000000', '10000')] },
      { date: '2026-12-30', intradayAccountId: 'paper', strategyProtocol: 'f'.repeat(64) },
    ),
  )
  expect(unknownHash.QUALIFICATION_GATE).toBe(Gate.Fail)
  expect(unknownHash.sessions[0]?.netMicros).toBeNull()

  const mixed = buildScorecard({
    intraday: [makeSession('2026-12-28', 'JEV_V59', v59Hash), makeSession('2026-12-29', 'JEV_V60', v60Hash)],
  })
  expect(Result.isFailure(mixed)).toBe(true)
  if (Result.isFailure(mixed)) {
    expect(Redacted.value(mixed.failure.cause)).toMatchObject({ _tag: 'MixedJevProtocols' })
  }

  const mixedFlow = buildScorecard({
    intraday: [makeSession('2026-12-28', 'JEV_V59', v59Hash), flowDay1],
  })
  expect(Result.isFailure(mixedFlow)).toBe(true)
  if (Result.isFailure(mixedFlow)) {
    expect(Redacted.value(mixedFlow.failure.cause)).toMatchObject({ _tag: 'MixedJevProtocols' })
  }
})

test('accepts JEV_V61 sessions with 3x triple-risk sizing and observedRanking in scorecard scope', () => {
  const v61Hash = jevPrograms.JEV_V61.strategyProtocol
  for (const observedRanking of [true, false] as const) {
    const date = '2026-12-30'
    const base = report(
      { date, openAt: at(date, '14:30:00.000000000'), closeAt: at(date, '21:00:00.000') },
      '14180000',
      'JEV_V61',
      'NVDA',
      149,
      { postedFeeDebitMicros: '10000', pendingFees: 0 },
    )
    const session = base.sessions[0]!
    const policy = {
      strategyProtocol: v61Hash,
      admissionMode: 'CONVICTION' as const,
      riskMultiplier: 3 as const,
      observedRanking,
    }
    const contribution = {
      policy,
      entries: 1,
      filledEntries: 1,
      partiallyFilledEntries: 0,
      fills: session.metrics.fills,
      grossRealizedMicros: session.metrics.realizedMicros!,
      directFeesMicros: session.metrics.directFeesMicros,
      afterDirectFeesMicros: (
        BigInt(session.metrics.realizedMicros!) - BigInt(session.metrics.directFeesMicros)
      ).toString(),
      tradedNotionalMicros: session.metrics.tradedNotionalMicros,
    }
    const v61Session = {
      ...base,
      sessions: [
        {
          ...session,
          strategyProtocolHashes: [v61Hash],
          entries: [
            {
              ...session.entries[0]!,
              xenonTag: 'P2_MID_SEMI' as const,
              xenonPolicy: policy,
            },
          ],
          xenonAttribution: {
            ...session.xenonAttribution!,
            byBasket: [
              {
                ...contribution,
                family: 'P2_MID' as const,
                originatingMinute: 60,
                tags: ['P2_MID_SEMI' as const],
                entryKind: 'FIRST_ENTRY' as const,
              },
            ],
            byPolicy: [
              {
                ...contribution,
                evaluations: 1,
                activeAdmitted: 1,
                activeRejected: 0,
              },
            ],
          },
        },
      ],
    }
    const card = Result.getOrThrow(
      buildScorecard({ intraday: [v61Session] }, { date, intradayAccountId: 'paper', strategyProtocol: v61Hash }),
    )
    expect(card.QUALIFICATION_GATE).toBe(Gate.Incomplete)
    expect(card.blockingReasons.some((r) => r.includes('conflict with the protocol'))).toBe(false)
    expect(card.sessions[0]?.netMicros).toBe('14170000')
    expect(card.intraday.slippage).toMatchObject({ cohort: 'JEV_V61', strategyProtocol: v61Hash })
    expect(card.protocolCohorts?.[0]).toMatchObject({
      cohort: 'JEV_V61',
      strategyProtocol: v61Hash,
      grossRealizedMicros: '14180000',
      feesMicros: '10000',
      netRealizedMicros: '14170000',
    })
  }
})

test('accepts shortened V60 holds only when they match the recorded session cutoff', () => {
  const v58Hash = jevPrograms.JEV_V58.strategyProtocol
  const v59Hash = jevPrograms.JEV_V59.strategyProtocol
  const v60Hash = jevPrograms.JEV_V60.strategyProtocol
  const v60FlowHash = candidateJevProtocolV60OrderFlowIdentity.protocolHash
  const date = '2026-12-30'

  const makeEntryAudit = (options: {
    readonly cohort: 'JEV_V58' | 'JEV_V59' | 'JEV_V60'
    readonly protocolHash: string
    readonly closeTime?: string
    readonly omitCalendar?: boolean
    readonly holdMinutes: number
    readonly xenonTag?: AuditEntry['xenonTag']
    readonly barCloseAt?: string
    readonly originatingMinute?: number
  }) => {
    const cal = {
      date,
      openAt: at(date, '14:30:00.000000000'),
      closeAt: at(date, options.closeTime ?? '21:00:00.000'),
    }
    const input = Result.getOrThrow(
      decodeAuditInput({
        schemaVersion: 'bayn.live-profitability-evidence.v3',
        sessions: [
          {
            date,
            asOf: at(date, '22:05:00.000'),
            expectedSession: null,
            dayStartAt: at(date, '05:00:00.000'),
            calendar: options.omitCalendar === true ? null : { openAt: at(date, '14:30:00.000'), closeAt: cal.closeAt },
            openingEquityMicros: '100000000000',
            openingPositions: [],
            positionMarks: [],
            strategyProtocolHashes: [options.protocolHash],
            entries: [
              {
                id: 'entry',
                sleeve: options.cohort,
                symbol: 'NVDA',
                side: OrderSide.Buy,
                quantityAtoms: '1000000000',
                signalMicros: '100000000',
                referenceMicros: '100000000',
                holdMinutes: options.holdMinutes,
                ...(options.xenonTag === undefined ? {} : { xenonTag: options.xenonTag }),
                ...(options.barCloseAt === undefined ? {} : { barCloseAt: options.barCloseAt }),
                ...(options.originatingMinute === undefined ? {} : { originatingMinute: options.originatingMinute }),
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
                openedAt: at(date, '15:20:00.000000001'),
                terminalAt: at(date, '15:20:00.000000003'),
              },
            ].map((order) => ({
              ...order,
              parentId: null,
              symbol: 'NVDA',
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
                at: at(date, '15:20:00.000000002'),
                priceAtoms: '100000000000',
                realizedMicros: '14180000',
              },
            ].map((fill) => ({ ...fill, symbol: 'NVDA', quantityAtoms: '1000000000', feeMicros: '0' })),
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
            postedFeeDebitMicros: '10000',
            pendingFees: 0,
            missingFillEvents: 0,
            unverifiedDecisions: 0,
          },
        ],
      }),
    )
    return analyzeProfitability(input)
  }

  // Positive cases: both V60 identities accept exact effective session horizons and retained base holds.
  for (const protocolHash of [v60Hash, v60FlowHash] as const) {
    for (const spec of [
      // Regular 390m day: P2 exit minute is 329.
      {
        closeTime: '21:00:00.000',
        xenonTag: 'P2_MID_SEMI' as const,
        barCloseAt: at(date, '18:31:00.000'),
        originatingMinute: 240,
        holdMinutes: 89,
      },
      // Regular 390m day with 2m grace: sourceMinute = 302, 329 - 302 = 27.
      {
        closeTime: '21:00:00.000',
        xenonTag: 'P2_MID_MEGA' as const,
        barCloseAt: at(date, '19:33:00.000'),
        originatingMinute: 300,
        holdMinutes: 27,
      },
      // Early-close 210m half day: P2 exit minute is min(329, 205 - 5) = 200.
      {
        closeTime: '18:00:00.000',
        xenonTag: 'P2_MID_ETF' as const,
        barCloseAt: at(date, '16:01:00.000'),
        originatingMinute: 90,
        holdMinutes: 110,
      },
      {
        closeTime: '18:00:00.000',
        xenonTag: 'P2_MID_SEMI' as const,
        barCloseAt: at(date, '17:01:00.000'),
        originatingMinute: 150,
        holdMinutes: 50,
      },
      // Short 120m session: opening exit minute is (120 - 5) - 1 = 114.
      {
        closeTime: '16:30:00.000',
        xenonTag: 'F1_DIR_SEMI' as const,
        barCloseAt: at(date, '14:32:00.000'),
        originatingMinute: 1,
        holdMinutes: 113,
      },
      {
        closeTime: '16:30:00.000',
        xenonTag: 'F3_W1B_ETF' as const,
        barCloseAt: at(date, '15:00:00.000'),
        originatingMinute: 29,
        holdMinutes: 85,
      },
      // Pre-#17883 V60 entries stamped with exact base hold remain accepted with or without barCloseAt.
      { xenonTag: 'F1_MEGA_HEDGE' as const, holdMinutes: 119 },
      { xenonTag: 'F3_W1B_ETF' as const, holdMinutes: 90 },
      { xenonTag: 'P2_MID_SEMI' as const, holdMinutes: 149 },
      { xenonTag: 'P2_MID_SEMI' as const, barCloseAt: at(date, '18:31:00.000'), holdMinutes: 149 },
      { holdMinutes: 119 },
    ]) {
      const audit = makeEntryAudit({ cohort: 'JEV_V60', protocolHash, ...spec })
      const card = Result.getOrThrow(buildScorecard({ intraday: [audit] }))
      expect(card.QUALIFICATION_GATE).toBe(Gate.Incomplete)
      expect(card.sessions[0]!.critical).toEqual([])
      expect(card.sessions[0]!.netMicros).toBe('14170000')
      expect(card.intraday.slippage).toMatchObject({ cohort: 'JEV_V60', strategyProtocol: protocolHash })
    }
  }

  // Negative / malformed / ambiguous cases fail closed with Gate.Fail and netMicros: null.
  for (const spec of [
    // Wrong shortened hold (off by 1 in either direction).
    {
      cohort: 'JEV_V60' as const,
      protocolHash: v60Hash,
      xenonTag: 'P2_MID_SEMI' as const,
      barCloseAt: at(date, '18:31:00.000'),
      originatingMinute: 240,
      holdMinutes: 88,
    },
    {
      cohort: 'JEV_V60' as const,
      protocolHash: v60FlowHash,
      xenonTag: 'P2_MID_SEMI' as const,
      barCloseAt: at(date, '18:31:00.000'),
      originatingMinute: 240,
      holdMinutes: 90,
    },
    // Unnecessary shortening on early entry.
    {
      cohort: 'JEV_V60' as const,
      protocolHash: v60Hash,
      xenonTag: 'P2_MID_SEMI' as const,
      barCloseAt: at(date, '16:01:00.000'),
      originatingMinute: 90,
      holdMinutes: 89,
    },
    {
      cohort: 'JEV_V60' as const,
      protocolHash: v60FlowHash,
      xenonTag: 'F1_MEGA_HEDGE' as const,
      barCloseAt: at(date, '14:32:00.000'),
      originatingMinute: 1,
      holdMinutes: 60,
    },
    // Exceeds base hold.
    {
      cohort: 'JEV_V60' as const,
      protocolHash: v60Hash,
      xenonTag: 'P2_MID_SEMI' as const,
      barCloseAt: at(date, '16:01:00.000'),
      holdMinutes: 150,
    },
    {
      cohort: 'JEV_V60' as const,
      protocolHash: v60FlowHash,
      xenonTag: 'F1_DIR_SEMI' as const,
      barCloseAt: at(date, '14:32:00.000'),
      holdMinutes: 120,
    },
    // Missing timing proof for shortened hold.
    { cohort: 'JEV_V60' as const, protocolHash: v60Hash, xenonTag: 'P2_MID_SEMI' as const, holdMinutes: 89 },
    { cohort: 'JEV_V60' as const, protocolHash: v60FlowHash, barCloseAt: at(date, '18:31:00.000'), holdMinutes: 89 },
    {
      cohort: 'JEV_V60' as const,
      protocolHash: v60Hash,
      omitCalendar: true,
      xenonTag: 'P2_MID_SEMI' as const,
      barCloseAt: at(date, '18:31:00.000'),
      holdMinutes: 89,
    },
    // Conflicting barCloseAt vs originatingMinute.
    {
      cohort: 'JEV_V60' as const,
      protocolHash: v60Hash,
      xenonTag: 'P2_MID_SEMI' as const,
      barCloseAt: at(date, '18:31:00.000'),
      originatingMinute: 210,
      holdMinutes: 89,
    },
    {
      cohort: 'JEV_V60' as const,
      protocolHash: v60FlowHash,
      xenonTag: 'P2_MID_SEMI' as const,
      barCloseAt: at(date, '18:31:00.000'),
      originatingMinute: 241,
      holdMinutes: 89,
    },
    // Non-minute-aligned barCloseAt and at/after exit cutoff.
    {
      cohort: 'JEV_V60' as const,
      protocolHash: v60Hash,
      xenonTag: 'P2_MID_SEMI' as const,
      barCloseAt: at(date, '18:31:30.000'),
      originatingMinute: 240,
      holdMinutes: 89,
    },
    {
      cohort: 'JEV_V60' as const,
      protocolHash: v60Hash,
      xenonTag: 'P2_MID_SEMI' as const,
      barCloseAt: at(date, '20:00:00.000'),
      originatingMinute: 329,
      holdMinutes: 1,
    },
    {
      cohort: 'JEV_V60' as const,
      protocolHash: v60FlowHash,
      xenonTag: 'P2_MID_SEMI' as const,
      barCloseAt: at(date, '20:01:00.000'),
      originatingMinute: 330,
      holdMinutes: 1,
    },
    // Shortened hold strictly rejected on JEV_V58 and JEV_V59 even with valid timing proof.
    {
      cohort: 'JEV_V58' as const,
      protocolHash: v58Hash,
      xenonTag: 'P2_MID_SEMI' as const,
      barCloseAt: at(date, '18:31:00.000'),
      originatingMinute: 240,
      holdMinutes: 89,
    },
    {
      cohort: 'JEV_V59' as const,
      protocolHash: v59Hash,
      xenonTag: 'P2_MID_SEMI' as const,
      barCloseAt: at(date, '18:31:00.000'),
      originatingMinute: 240,
      holdMinutes: 89,
    },
    // Mismatched tag base hold.
    { cohort: 'JEV_V60' as const, protocolHash: v60Hash, xenonTag: 'F1_MEGA_HEDGE' as const, holdMinutes: 149 },
    { cohort: 'JEV_V60' as const, protocolHash: v60FlowHash, xenonTag: 'F3_W1B_ETF' as const, holdMinutes: 119 },
  ]) {
    const audit = makeEntryAudit(spec)
    const card = Result.getOrThrow(buildScorecard({ intraday: [audit] }))
    expect(card.QUALIFICATION_GATE).toBe(Gate.Fail)
    expect(card.sessions[0]!.netMicros).toBeNull()
  }
})
