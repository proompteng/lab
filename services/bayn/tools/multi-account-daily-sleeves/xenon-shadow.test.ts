import { describe, expect, test } from 'bun:test'
import { ConfigProvider, Effect, Result } from 'effect'
import { HttpClient } from 'effect/http'

import {
  evaluateShadowCompoundingStep,
  initializeShadowCompounding,
  ShadowSleeveLifecycle,
} from '@/src/compounding/shadow-advisor'
import { OrderSide, OrderStatus, OrderType, TerminalOutcome } from '@/src/execution/contracts'
import { buildSelfLearningFeedbackReceipt } from '@/src/forward-performance/prospective-shadow-challenger'
import { canonicalHashV1Result } from '@/src/hash'
import { v52CandidateSymbols } from '@/src/jev/v47-equity-policy'
import type { Panel } from '@/src/strategy/deterministic-intraday-core/model'
import type { XenonHistorySnapshot } from '@/src/strategy/xenon-intraday-core/signals'
import { EntrySkipReason, type AuditInput } from '@/tools/reports/live-profitability/evidence'
import { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
import { Gate } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { scorePaperDay } from './paper-results'
import {
  buildXenonShadowDay,
  isXenonV58Session,
  learnXenonShadow,
  toLiveSessionSummaryForComparison,
  xenonShadowCompoundingConfig,
  xenonShadowPolicy,
} from './xenon-shadow'

const accountId = '11111111-1234-4234-8123-000000000001'
const v58Protocol = jevPrograms.JEV_V58.strategyProtocol
const at = (date: string, time: string) => `${date}T${time}:00.000Z`

const makeHistory = (): XenonHistorySnapshot => {
  const days = 20
  const n = v52CandidateSymbols.length
  return {
    histCloses: Array.from({ length: days }, (_, d) =>
      Array.from({ length: n }, (_, i) => 100 + i * 2 + (d % 3) * 0.1),
    ),
    histRanges: Array.from({ length: days }, () => Array.from({ length: n }, () => 200)),
    histDvols: Array.from({ length: days }, () => Array.from({ length: n }, () => 100_000_000)),
    lastSymbols: [...v52CandidateSymbols],
  }
}

const makePanel = (totalMinutes: 390 | 210, gapSymbol?: string, gapMinute?: number): Panel => {
  const panel: Record<
    string,
    ({ open: number; high: number; low: number; close: number; vwap: number; volume: number } | null)[]
  > = {}
  for (let i = 0; i < v52CandidateSymbols.length; i += 1) {
    const sym = v52CandidateSymbols[i]!
    const prevClose = 100 + i * 2 + (19 % 3) * 0.1
    const isQqq = sym === 'QQQ'
    const isSemi = sym === 'NVDA' || sym === 'AMD' || sym === 'SMH' || sym === 'AVGO'
    panel[sym] = Array.from({ length: totalMinutes }, (_, m) => {
      if (sym === gapSymbol && m === gapMinute) return null
      const drift = isQqq ? 0.004 : isSemi ? 0.012 : 0.002
      const open = m === 0 ? prevClose * (1 + drift) : prevClose * (1 + drift + m * 0.00002)
      const close = open * (m < 120 ? 1.0003 : 0.9999)
      return {
        open,
        high: Math.max(open, close) * 1.0005,
        low: Math.min(open, close) * 0.9995,
        close,
        vwap: (open + close) / 2,
        volume: 10_000,
      }
    })
  }
  return panel
}

const makeXenonAuditInput = (
  date: AuditInput['sessions'][number]['date'],
  overrides: Partial<AuditInput['sessions'][number]> = {},
): AuditInput => ({
  schemaVersion: 'bayn.live-profitability-evidence.v3',
  sessions: [
    {
      date,
      asOf: at(date, '21:35'),
      expectedSession: null,
      dayStartAt: at(date, '05:00'),
      calendar: { openAt: at(date, '14:30'), closeAt: at(date, '21:00') },
      openingEquityMicros: '100000000000',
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
      postedFeeDebitMicros: '0',
      pendingFees: 0,
      missingFillEvents: 0,
      unverifiedDecisions: 0,
      market: { bars: [], quotes: [] },
      controller: [
        {
          id: 'pass-1',
          at: at(date, '15:00'),
          noAdmissibleCut: false,
          closeMarketDataUnavailable: false,
          closeWindowExpired: false,
        },
      ],
      entries: [
        {
          id: `${date}-entry-1`,
          sleeve: 'JEV_V58',
          symbol: 'NVDA',
          side: OrderSide.Buy,
          quantityAtoms: '10000000000',
          signalMicros: '100000000',
          referenceMicros: '100000000',
          holdMinutes: 119,
          xenonTag: 'F1_DIR_SEMI',
          barCloseAt: at(date, '14:32'),
          decidedAt: `${date}T14:32:00.400Z`,
        },
      ],
      skippedEntries: [
        {
          id: `${date}-skip-short`,
          sleeve: 'JEV_V58',
          symbol: 'MRVL',
          side: OrderSide.Sell,
          xenonTag: 'F3_W1A_S',
          reason: EntrySkipReason.ShortBidDepth,
          plannedNotionalMicros: '21000000000',
          barCloseAt: at(date, '15:00'),
          decidedAt: `${date}T15:00:00.300Z`,
          detail: 'Displayed bid depth below minimum',
        },
      ],
      orders: [
        {
          id: `${date}-ord-in`,
          entryId: `${date}-entry-1`,
          parentId: null,
          symbol: 'NVDA',
          side: OrderSide.Buy,
          type: OrderType.Limit,
          status: OrderStatus.Filled,
          quantityAtoms: '10000000000',
          limitMicros: '100100000',
          stopMicros: null,
          exitReferenceMicros: null,
          openedAt: `${date}T14:32:00.900Z`,
          terminalAt: `${date}T14:32:01.200Z`,
          submitStartedAt: `${date}T14:32:00.600Z`,
          brokerAckAt: `${date}T14:32:00.900Z`,
          protective: false,
        },
        {
          id: `${date}-ord-out`,
          entryId: null,
          parentId: null,
          symbol: 'NVDA',
          side: OrderSide.Sell,
          type: OrderType.Limit,
          status: OrderStatus.Filled,
          quantityAtoms: '10000000000',
          limitMicros: '102000000',
          stopMicros: null,
          exitReferenceMicros: '102000000',
          openedAt: at(date, '16:31'),
          terminalAt: `${date}T16:31:00.200Z`,
          protective: false,
        },
      ],
      fills: [
        {
          id: `${date}-fill-in`,
          orderId: `${date}-ord-in`,
          symbol: 'NVDA',
          side: OrderSide.Buy,
          at: `${date}T14:32:01.200Z`,
          quantityAtoms: '10000000000',
          priceAtoms: '100050000000',
          feeMicros: '0',
          realizedMicros: '0',
        },
        {
          id: `${date}-fill-out`,
          orderId: `${date}-ord-out`,
          symbol: 'NVDA',
          side: OrderSide.Sell,
          at: `${date}T16:31:00.200Z`,
          quantityAtoms: '10000000000',
          priceAtoms: '102000000000',
          feeMicros: '0',
          realizedMicros: '19500000',
        },
      ],
      ...overrides,
    },
  ],
})

const runScore = (
  date: string,
  auditInput: AuditInput,
  xenonMarket: {
    readonly readPriorHistory: (sessionDate: string) => Effect.Effect<XenonHistorySnapshot, unknown>
    readonly readOneMinBars: () => Effect.Effect<Panel, unknown>
    readonly readExecutionOneMinBars?: () => Effect.Effect<Panel | null, unknown>
  },
  strategyProtocol: string | null = v58Protocol,
  nextOpen: string | null = null,
) =>
  Effect.runPromise(
    scorePaperDay(
      { sessionDate: date },
      {
        input: auditInput,
        clocks: {
          strategyProtocol,
          nextOpen,
          available: new Map(),
          entryBindings: new Map(),
          decisions: new Map(),
          v53ExitPlans: new Map(),
        },
        overnightCash: { reconciledAt: at(date, '21:35'), cashMicros: '100019500000' },
        executionQuality: {
          windowSessions: 30,
          fillSlippage: [],
          orderChurn: [],
          postedFees: [],
          windowFilledIntents: { overall: 0, byStrategySymbol: [] },
        },
        daily: { intradayAccountId: accountId, date, strategyProtocol },
      },
      { xenonMarket },
    ).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die('must not hit network in unit test')),
      ),
    ),
  )

describe('xenon-shadow daily sleeves wiring', () => {
  test('counts each short once across pre-submit expiries and sessions without skips', () => {
    const summarize = (date: AuditInput['sessions'][number]['date'], expired: boolean, skip: boolean) => {
      const sample = makeXenonAuditInput(date).sessions[0]!
      const input = makeXenonAuditInput(date, {
        entries: ['NVDA', 'AAPL', 'INTC', 'AMD'].map((symbol) => ({
          ...sample.entries[0]!,
          id: symbol,
          symbol,
          side: OrderSide.Sell,
          ...(expired ? { intentTerminalOutcome: TerminalOutcome.Expired } : {}),
        })),
        skippedEntries: skip ? sample.skippedEntries! : [],
        orders: [],
        fills: [],
      })
      return toLiveSessionSummaryForComparison(analyzeProfitability(input).sessions[0]!)
    }
    const rate = (...liveSessions: ReturnType<typeof summarize>[]) =>
      Result.getOrThrow(buildSelfLearningFeedbackReceipt({ liveSessions })).signals.find(
        (signal) => signal.code === 'SHORT_BID_DEPTH_STARVATION',
      )?.observedValue

    expect(rate(summarize('2026-12-21', false, true), summarize('2026-12-22', false, false))).toBeUndefined()
    expect(rate(summarize('2026-12-21', true, true))).toBe(0.2)
  })

  test('wires Xenon parity shortfall, self-learning feedback, and ShadowSession into Monday scorePaperDay', async () => {
    const monday = '2026-12-21'
    const history = makeHistory()
    const panel = makePanel(390)
    const result = await runScore(monday, makeXenonAuditInput(monday), {
      readPriorHistory: () => Effect.succeed(history),
      readOneMinBars: () => Effect.succeed(panel),
    })

    expect(result.scorecard.QUALIFICATION_GATE).toBe(Gate.Incomplete)
    expect(result.scorecard).toHaveProperty('xenonDiagnostics')
    expect(result.scorecard).toHaveProperty('shadowComparison')
    expect(result.xenonShadowDay).not.toBeNull()
    const day = result.xenonShadowDay!
    expect(day.schemaVersion).toBe('bayn.xenon-daily-shadow.v1')
    expect(day.mode).toBe('shadow')
    expect(day.grantsLiveCapitalAuthority).toBe(false)
    expect(day.parity.status).toBe('ok')
    if (day.parity.status === 'ok') {
      expect(day.parity.parity.schemaVersion).toBe('bayn.xenon-parity-shadow.v1')
      expect(day.parity.parity.grantsLiveCapitalAuthority).toBe(false)
      expect(day.parity.parity.status).toBe('MEASURED')
      expect(day.parity.v59CausalControlChallenger).toBeUndefined()
      expect(day.parity.v59P2SingleLegChallenger).toBeUndefined()
      expect(day.parity.v59WinnerHoldChallenger).toBeUndefined()
      expect(day.parity.v59P2SingleLegWinnerHoldChallenger).toBeUndefined()
      expect(day.parity.v59ReentryGatedChallenger).toBeUndefined()
      expect(day.parity.parity.theoreticalLegCount).toBeGreaterThan(0)
      expect(day.parity.challenger.challengerId).toBe('xenon-v2d-theoretical-parity')
    }
    expect(day.selfLearningFeedback.schemaVersion).toBe('bayn.self-learning-feedback.v1')
    expect(day.selfLearningFeedback.grantsLiveCapitalAuthority).toBe(false)
    expect(day.shadowSession.status).toBe('ready')
    if (day.shadowSession.status === 'ready') {
      const init = Result.getOrThrow(initializeShadowCompounding(xenonShadowCompoundingConfig))
      const stepped = Result.getOrThrow(evaluateShadowCompoundingStep(init, day.shadowSession.session))
      expect(stepped.receipt.grantsLiveCapitalAuthority).toBe(false)
      expect(stepped.receipt.sessionDate).toBe(monday)
    }
    expect(result.intraday).toHaveProperty('xenonParityShadow')
    expect(result.intraday).toHaveProperty('selfLearningFeedback')
    expect(result.intraday).toHaveProperty('shadowCompoundingSession')
  })

  test('fails closed on missing bars, missing history, unsettled live sessions, and unclosed legs', async () => {
    const monday = '2026-12-21'
    const history = makeHistory()

    // 1. Failed history fetch -> unavailable parity & blocked compounding session.
    const noHistory = await runScore(monday, makeXenonAuditInput(monday), {
      readPriorHistory: () => Effect.fail({ _tag: 'IntradayShadowMarketError', stage: 'config', message: 'missing' }),
      readOneMinBars: () => Effect.succeed(makePanel(390)),
    })
    expect(noHistory.xenonShadowDay?.parity).toEqual({ status: 'unavailable', reason: 'history:config' })
    expect(noHistory.xenonShadowDay?.shadowSession.status).toBe('blocked')

    // 2. Missing minute bar during active trade -> INCOMPLETE parity & blocked compounding session.
    const gapped = await runScore(monday, makeXenonAuditInput(monday), {
      readPriorHistory: () => Effect.succeed(history),
      readOneMinBars: () => Effect.succeed(makePanel(390, 'NVDA', 15)),
    })
    expect(gapped.xenonShadowDay?.parity.status).toBe('ok')
    if (gapped.xenonShadowDay?.parity.status === 'ok') {
      expect(gapped.xenonShadowDay.parity.parity.status).toBe('INCOMPLETE')
    }
    expect(gapped.xenonShadowDay?.shadowSession.status).toBe('blocked')

    // 3. Pending fees on live session -> blocked compounding session.
    const pending = await runScore(monday, makeXenonAuditInput(monday, { pendingFees: 1 }), {
      readPriorHistory: () => Effect.succeed(history),
      readOneMinBars: () => Effect.succeed(makePanel(390)),
    })
    expect(pending.xenonShadowDay?.shadowSession.status).toBe('blocked')

    // 4. Unclosed live leg (entry filled, no exit order/fill) -> INCOMPLETE parity.
    const base = makeXenonAuditInput(monday).sessions[0]!
    const unclosed = await runScore(
      monday,
      makeXenonAuditInput(monday, {
        orders: [base.orders[0]!],
        fills: [base.fills[0]!],
      }),
      {
        readPriorHistory: () => Effect.succeed(history),
        readOneMinBars: () => Effect.succeed(makePanel(390)),
      },
    )
    expect(unclosed.xenonShadowDay?.parity.status).toBe('ok')
    if (unclosed.xenonShadowDay?.parity.status === 'ok') {
      expect(unclosed.xenonShadowDay.parity.parity.status).toBe('INCOMPLETE')
      expect(unclosed.xenonShadowDay.parity.parity.liveNetPnlMicros).toBeNull()
    }
    expect(unclosed.xenonShadowDay?.shadowSession.status).toBe('blocked')
  })

  test('learnXenonShadow compounds multi-day sessions and rejects continuity tampering', async () => {
    const monday = '2026-12-21'
    const tuesday = '2026-12-22'
    const history = makeHistory()
    const panel = makePanel(390)
    const reader = {
      readPriorHistory: () => Effect.succeed(history),
      readOneMinBars: () => Effect.succeed(panel),
    }

    const d1 = (await runScore(monday, makeXenonAuditInput(monday), reader)).xenonShadowDay!
    const d2 = (await runScore(tuesday, makeXenonAuditInput(tuesday), reader)).xenonShadowDay!
    const priorPolicy = Result.getOrThrow(
      canonicalHashV1Result({
        ...xenonShadowPolicy,
        version: 'bayn.xenon.shadow.v4',
        controlProtocol: v58Protocol,
      }),
    )
    const { contentHash: _hash, ...oldDay } = { ...d1, policy: priorPolicy }
    const archived = { ...oldDay, contentHash: Result.getOrThrow(canonicalHashV1Result(oldDay)) }
    expect(d1.policy).not.toBe(priorPolicy)
    expect(learnXenonShadow(null, archived, '2026-12-22T10:20:00.000Z', 'a'.repeat(40))).toBeNull()
    const step1 = learnXenonShadow(null, d1, '2026-12-22T10:20:00.000Z', 'a'.repeat(40))
    expect(step1).not.toBeNull()
    expect(step1!.report.sessionsObserved).toBe(1)
    expect(step1!.report.compounding.status).toBe('evaluated')
    if (step1!.report.compounding.status === 'evaluated') {
      const snap = step1!.report.compounding.snapshot
      expect(snap.grantsLiveCapitalAuthority).toBe(false)
      expect(snap.openingPlan.experimentWeightMicros).toBe('200000')
      expect(snap.sleeves.map((s) => s.lifecycle)).toEqual([
        ShadowSleeveLifecycle.AuthorizedMicro,
        ShadowSleeveLifecycle.AuthorizedMicro,
      ])
      expect(snap.closingWealthMicros).not.toBe(snap.openingWealthMicros)
    }

    const step2 = learnXenonShadow(step1!.track, d2, '2026-12-23T10:20:00.000Z', 'a'.repeat(40))
    expect(step2).not.toBeNull()
    expect(step2!.report.sessionsObserved).toBe(2)
    expect(step2!.report.shadowComparison.totalLiveSessions).toBe(2)
    expect(step2!.report.compounding.status).toBe('evaluated')
    if (step1!.report.compounding.status === 'evaluated' && step2!.report.compounding.status === 'evaluated') {
      expect(step2!.report.compounding.snapshot.previousReceiptSha256).toBe(step1!.report.compounding.snapshot.sha256)
      expect(step2!.report.compounding.snapshot.closingWealthMicros).not.toBe(
        step1!.report.compounding.snapshot.closingWealthMicros,
      )
    }

    // Duplicate session date, non-monotonic timestamp, account mismatch, and tampered historyHash all fail closed.
    expect(learnXenonShadow(step1!.track, d1, '2026-12-23T10:20:00.000Z', 'a'.repeat(40))).toBeNull()
    expect(learnXenonShadow(step1!.track, d2, '2026-12-22T10:19:00.000Z', 'a'.repeat(40))).toBeNull()
    expect(
      learnXenonShadow(
        { ...step1!.track, historyHash: '0'.repeat(64) },
        d2,
        '2026-12-23T10:20:00.000Z',
        'a'.repeat(40),
      ),
    ).toBeNull()
    expect(
      learnXenonShadow(
        { ...step1!.track, accountHash: 'f'.repeat(64) },
        d2,
        '2026-12-23T10:20:00.000Z',
        'a'.repeat(40),
      ),
    ).toBeNull()

    // Blocked day 3 keeps compounding blocked without fabricating wealth.
    const wednesday = '2026-12-23'
    const wedAudit = analyzeProfitability(makeXenonAuditInput(wednesday)).sessions[0]!
    const d3Blocked = buildXenonShadowDay({
      accountId,
      nextOpen: null,
      strategyProtocol: v58Protocol,
      analyzed: wedAudit,
      parity: { status: 'unavailable', reason: 'bars:http-503' },
      shadowComparison: null,
    })
    const step3 = learnXenonShadow(step2!.track, d3Blocked, '2026-12-24T10:20:00.000Z', 'a'.repeat(40))
    expect(step3).not.toBeNull()
    expect(step3!.report.compounding.status).toBe('blocked')
    expect(step3!.report.policy).toBe(d1.policy)
    expect(Result.getOrThrow(canonicalHashV1Result(step3!.track.observations))).toBe(step3!.track.historyHash)
  })

  test('non-Xenon sessions skip Xenon parity market reads and omit Xenon fields from intraday', async () => {
    const monday = '2026-12-21'
    let calls = 0
    const nonXenon = makeXenonAuditInput(monday, {
      entries: [],
      skippedEntries: [],
      orders: [],
      fills: [],
    })
    expect(isXenonV58Session(jevPrograms.JEV_V53.strategyProtocol, nonXenon.sessions[0]!)).toBe(false)
    const result = await runScore(
      monday,
      nonXenon,
      {
        readPriorHistory: () => {
          calls += 1
          return Effect.die('must not call Xenon reader for non-Xenon session')
        },
        readOneMinBars: () => {
          calls += 1
          return Effect.die('must not call Xenon reader for non-Xenon session')
        },
      },
      jevPrograms.JEV_V53.strategyProtocol,
    )
    expect(calls).toBe(0)
    expect(result.xenonShadowDay).toBeNull()
    expect('xenonParityShadow' in result.intraday).toBe(false)
    expect('selfLearningFeedback' in result.intraday).toBe(false)
    expect('shadowCompoundingSession' in result.intraday).toBe(false)
  })

  test('keeps empty Xenon sessions on the exact morning or rolling v59 identity without qualifying missing evidence', async () => {
    const monday = '2026-12-21'
    const morning = '3a89ed161395b2f7ea106bb7e769695bb84cfb8112452090cd9ac8bb134dff56'
    const audit = makeXenonAuditInput(monday, {
      entries: [],
      skippedEntries: [],
      fills: [],
      orders: [],
      unverifiedDecisions: 1,
      controller: [
        {
          id: 'reconcile',
          at: at(monday, '14:35'),
          noAdmissibleCut: true,
          closeMarketDataUnavailable: false,
          closeWindowExpired: false,
        },
      ],
    })
    expect(isXenonV58Session(null, audit.sessions[0]!)).toBe(false)
    expect(isXenonV58Session('0'.repeat(64), audit.sessions[0]!)).toBe(false)
    const policies = new Set<string>()
    for (const strategyProtocol of [morning, jevPrograms.JEV_V59.strategyProtocol]) {
      const result = await runScore(
        monday,
        audit,
        {
          readPriorHistory: () => Effect.succeed(makeHistory()),
          readOneMinBars: () => Effect.succeed(makePanel(390)),
        },
        strategyProtocol,
      )
      expect(result.scorecard.intraday.slippage).toMatchObject({ cohort: 'JEV_V59', strategyProtocol, samples: 0 })
      expect(result.scorecard.QUALIFICATION_GATE).toBe(Gate.Fail)
      expect(result.scorecard.blockingReasons.join(' ')).toContain('Unverified decisions: 1')
      expect(result.scorecard.registeredSessions).toBe(0)
      expect(result.xenonShadowDay?.parity.status).toBe('ok')
      const measured = result.xenonShadowDay!.parity
      if (measured.status !== 'ok') throw new Error('Missing parity')
      expect(measured.parity.protocolSchemaVersion).toBe('bayn.jev.protocol.v59')
      expect(measured.parity.status).toBe('INCOMPLETE')
      expect(measured.challenger.protocolSchemaVersion).toBe('bayn.jev.protocol.v59')
      expect(measured.challenger.status).toBe('INCOMPLETE')
      expect(measured.challenger.netPnlMicros).toBeNull()
      expect(measured.v59ApprovedChallenger?.status).toBe('INCOMPLETE')
      expect(measured.v59ApprovedChallenger?.netPnlMicros).toBeNull()
      expect(measured.v59CausalControlChallenger?.status).toBe('INCOMPLETE')
      expect(measured.v59CausalControlChallenger?.netPnlMicros).toBeNull()
      expect(measured.v59P2SingleLegChallenger?.status).toBe('INCOMPLETE')
      expect(measured.v59P2SingleLegChallenger?.netPnlMicros).toBeNull()
      expect(measured.v59WinnerHoldChallenger?.status).toBe('INCOMPLETE')
      expect(measured.v59WinnerHoldChallenger?.netPnlMicros).toBeNull()
      expect(measured.v59P2SingleLegWinnerHoldChallenger?.status).toBe('INCOMPLETE')
      expect(measured.v59P2SingleLegWinnerHoldChallenger?.netPnlMicros).toBeNull()
      expect(measured.v59ReentryGatedChallenger?.challengerId).toBe('xenon-v59-jev-reentry-gated-parity')
      expect(measured.v59ReentryGatedChallenger?.status).toBe('INCOMPLETE')
      expect(measured.v59ReentryGatedChallenger?.netPnlMicros).toBeNull()
      expect(result.xenonShadowDay?.shadowSession.status).toBe('blocked')
      if (strategyProtocol === morning) expect(measured.scheduleComparison).toBeNull()
      else {
        expect(measured.scheduleComparison?.rolling.variant).toBe('rolling')
        expect(measured.scheduleComparison?.netDeltaMicros).not.toBeNull()
        expect(measured.scheduleComparison?.gatedRolling.variant).toBe('gated_rolling')
        expect(measured.scheduleComparison?.gatedRolling.grantsLiveCapitalAuthority).toBe(false)
      }
      if ('shadowComparison' in result.scorecard && result.scorecard.shadowComparison !== undefined) {
        expect(result.scorecard.shadowComparison.challengers).toHaveLength(12)
        for (const row of result.scorecard.shadowComparison.challengers) {
          expect(row.matchedSessions).toBe(0)
          expect(row.incompleteSessions).toBe(1)
          expect(row.status).toBe('INSUFFICIENT_DATA')
          expect(row.cumulativeChallengerNetMicros).toBe('0')
          expect(row.cumulativeExcessNetMicros).toBe('0')
          expect(row.meanDailyExcessBps).toBeNull()
        }
      } else {
        throw new Error('Expected shadowComparison on incomplete JEV_V59 scorecard')
      }
      const incompleteLearned = learnXenonShadow(
        null,
        result.xenonShadowDay!,
        '2026-12-22T10:20:00.000Z',
        'd'.repeat(40),
      )
      expect(incompleteLearned).not.toBeNull()
      policies.add(incompleteLearned!.track.policy)
      expect(incompleteLearned!.report.compounding.status).toBe('blocked')
      expect(incompleteLearned!.report.shadowComparison.challengers).toHaveLength(12)
      for (const row of incompleteLearned!.report.shadowComparison.challengers) {
        expect(row.matchedSessions).toBe(0)
        expect(row.incompleteSessions).toBe(1)
        expect(row.status).toBe('INSUFFICIENT_DATA')
        expect(row.cumulativeChallengerNetMicros).toBe('0')
        expect(row.meanDailyExcessBps).toBeNull()
      }
    }
    expect(policies.size).toBe(2)
  })

  test('recognizes JEV_V59 protocol and sleeve for daily sleeves Xenon shadow', async () => {
    const monday = '2026-12-21'
    const v59Protocol = jevPrograms.JEV_V59.strategyProtocol
    const baseSession = makeXenonAuditInput(monday).sessions[0]!
    const v59Audit = makeXenonAuditInput(monday, {
      entries: baseSession.entries.map((entry) => ({ ...entry, sleeve: 'JEV_V59' })),
      skippedEntries: (baseSession.skippedEntries ?? []).map((entry) => ({
        ...entry,
        sleeve: 'JEV_V59',
      })),
    })
    expect(isXenonV58Session(v59Protocol, v59Audit.sessions[0]!)).toBe(true)
    const result = await runScore(
      monday,
      v59Audit,
      {
        readPriorHistory: () => Effect.succeed(makeHistory()),
        readOneMinBars: () => Effect.succeed(makePanel(390)),
      },
      v59Protocol,
    )
    expect(result.scorecard).toHaveProperty('xenonDiagnostics')
    expect(result.xenonShadowDay).not.toBeNull()
    expect(result.xenonShadowDay?.parity.status).toBe('ok')
    if (result.xenonShadowDay?.parity.status === 'ok') {
      expect(result.xenonShadowDay.parity.parity.protocolSchemaVersion).toBe('bayn.jev.protocol.v59')
      expect(result.xenonShadowDay.parity.parity.rollingEntries).toBe(true)
      expect(result.xenonShadowDay.parity.parity.v59ApprovalParity?.pairedEvidenceStatus).toBe('PARTIAL_OR_UNVERIFIED')
      expect(result.xenonShadowDay.parity.v59ApprovedChallenger?.status).toBe('INCOMPLETE')
      expect(result.xenonShadowDay.parity.v59CausalControlChallenger?.status).toBe('INCOMPLETE')
      expect(result.xenonShadowDay.parity.v59CausalControlChallenger?.netPnlMicros).toBeNull()
      expect(result.xenonShadowDay.parity.v59P2SingleLegChallenger?.status).toBe('INCOMPLETE')
      expect(result.xenonShadowDay.parity.v59P2SingleLegChallenger?.netPnlMicros).toBeNull()
      expect(result.xenonShadowDay.parity.v59WinnerHoldChallenger?.status).toBe('INCOMPLETE')
      expect(result.xenonShadowDay.parity.v59WinnerHoldChallenger?.netPnlMicros).toBeNull()
      expect(result.xenonShadowDay.parity.v59P2SingleLegWinnerHoldChallenger?.status).toBe('INCOMPLETE')
      expect(result.xenonShadowDay.parity.v59P2SingleLegWinnerHoldChallenger?.netPnlMicros).toBeNull()
      expect(result.xenonShadowDay.parity.v59ReentryGatedChallenger?.status).toBe('INCOMPLETE')
    }
  })

  test('wires rolling JEV_V59 jevEvaluations through scorePaperDay and learnXenonShadow with only Jev-gated challenger', async () => {
    const monday = '2026-12-21'
    const v59Protocol = jevPrograms.JEV_V59.strategyProtocol
    const history = makeHistory()
    const panel = makePanel(390)
    const reader = {
      readPriorHistory: () => Effect.succeed(history),
      readOneMinBars: () => Effect.succeed(panel),
    }

    const probe = await runScore(
      monday,
      makeXenonAuditInput(monday, { entries: [], skippedEntries: [], orders: [], fills: [] }),
      reader,
      v59Protocol,
    )
    expect(probe.xenonShadowDay?.parity.status).toBe('ok')
    const detLegs =
      probe.xenonShadowDay?.parity.status === 'ok' ? probe.xenonShadowDay.parity.parity.theoreticalLegs : []
    expect(detLegs.length).toBeGreaterThanOrEqual(2)

    const [, ...vetoedLegs] = detLegs
    const makeAuditEval = (
      id: string,
      symbol: string,
      side: 'LONG' | 'SHORT',
      tag: string,
      signalMinute: number,
      admitted: boolean,
      reason: string | null,
      date = monday,
    ) => {
      const barCloseMs = Date.parse(at(date, '14:30')) + (signalMinute + 1) * 60_000
      return {
        id,
        cycleId: `cycle-${date}`,
        decisionHash: `hash-${id}`,
        decisionStatus: admitted ? ('PLANNED' as const) : ('NO_TRADE' as const),
        symbol,
        side: side === 'LONG' ? OrderSide.Buy : OrderSide.Sell,
        xenonTag: tag as NonNullable<AuditInput['sessions'][number]['jevEvaluations']>[number]['xenonTag'],
        admissionMode: 'VETO_ONLY' as const,
        usable: true,
        activeAdmitted: admitted,
        activeReason: reason,
        convictionAdmitted: admitted,
        convictionReason: reason,
        basketDroppedReason: null,
        barCloseAt: new Date(barCloseMs).toISOString(),
        decidedAt: new Date(barCloseMs + 400).toISOString(),
      }
    }

    const baseEvals = detLegs.map((leg, idx) =>
      makeAuditEval(
        `jev-eval-${monday}-${idx}`,
        leg.symbol,
        leg.side,
        leg.tag,
        leg.signalMinute,
        idx === 0,
        idx === 0 ? null : 'JEV_NEGATIVE_EDGE',
      ),
    )
    // Discover any gated-only rolling checkpoints freed by vetoing deterministic legs and supply real timely vetoes.
    const discovered = await runScore(
      monday,
      makeXenonAuditInput(monday, {
        entries: [],
        skippedEntries: [],
        orders: [],
        fills: [],
        jevEvaluations: baseEvals,
      }),
      reader,
      v59Protocol,
    )
    const gatedGaps =
      discovered.xenonShadowDay?.parity.status === 'ok'
        ? (discovered.xenonShadowDay.parity.parity.v59ApprovalParity?.v59GatedCoverageGaps ?? [])
        : []
    const extraGatedEvals = gatedGaps
      .filter((g) => g.startsWith('GATED_MISSING_JEV_EVALUATION:'))
      .map((g, i) => {
        const [, symbol, side, tag, minuteStr] = g.split(':')
        return makeAuditEval(
          `jev-gated-${monday}-${i}`,
          symbol!,
          side as 'LONG' | 'SHORT',
          tag!,
          Number(minuteStr!.slice(1)),
          false,
          'ROLLING_VETO',
        )
      })
    const jevEvaluations = [...baseEvals, ...extraGatedEvals]

    const scored = await runScore(
      monday,
      makeXenonAuditInput(monday, {
        entries: [],
        skippedEntries: [],
        orders: [],
        fills: [],
        jevEvaluations,
      }),
      reader,
      v59Protocol,
      at('2026-12-22', '14:30'),
    )
    expect(scored.xenonShadowDay?.parity.status).toBe('ok')
    if (scored.xenonShadowDay?.parity.status === 'ok') {
      const p = scored.xenonShadowDay.parity.parity
      expect(p.protocolSchemaVersion).toBe('bayn.jev.protocol.v59')
      expect(p.rollingEntries).toBe(true)
      expect(p.v59ApprovalParity?.pairedEvidenceStatus).toBe('MEASURED')
      expect(p.v59ApprovalParity?.vetoedCount).toBe(vetoedLegs.length)
      expect(scored.xenonShadowDay.parity.v59ApprovedChallenger?.challengerId).toBe('xenon-v59-jev-approved-parity')
      expect(scored.xenonShadowDay.parity.v59ApprovedChallenger?.status).toBe('MEASURED')
      expect(scored.xenonShadowDay.parity.v59CausalControlChallenger?.challengerId).toBe(
        'xenon-v59-jev-approved-causal-control',
      )
      expect(scored.xenonShadowDay.parity.v59CausalControlChallenger?.status).toBe('MEASURED')
      expect(scored.xenonShadowDay.parity.v59CausalControlChallenger?.grantsLiveCapitalAuthority).toBe(false)
      expect(scored.xenonShadowDay.parity.v59P2SingleLegChallenger?.challengerId).toBe(
        'xenon-v59-jev-p2-single-leg-shadow',
      )
      expect(scored.xenonShadowDay.parity.v59P2SingleLegChallenger?.status).toBe('MEASURED')
      expect(scored.xenonShadowDay.parity.v59P2SingleLegChallenger?.grantsLiveCapitalAuthority).toBe(false)
      expect(scored.xenonShadowDay.parity.v59WinnerHoldChallenger?.challengerId).toBe(
        'xenon-v59-jev-winner-hold-shadow',
      )
      expect(scored.xenonShadowDay.parity.v59WinnerHoldChallenger?.status).toBe('MEASURED')
      expect(scored.xenonShadowDay.parity.v59WinnerHoldChallenger?.grantsLiveCapitalAuthority).toBe(false)
      expect(scored.xenonShadowDay.parity.v59P2SingleLegWinnerHoldChallenger?.challengerId).toBe(
        'xenon-v59-jev-p2-single-leg-winner-hold-shadow',
      )
      expect(scored.xenonShadowDay.parity.v59P2SingleLegWinnerHoldChallenger?.status).toBe('MEASURED')
      expect(scored.xenonShadowDay.parity.v59P2SingleLegWinnerHoldChallenger?.grantsLiveCapitalAuthority).toBe(false)
      expect(scored.xenonShadowDay.parity.v59StrongRollingChallenger?.challengerId).toBe(
        'xenon-v59-jev-strong-rolling-1x-shadow',
      )
      expect(scored.xenonShadowDay.parity.v59StrongRollingChallenger?.grantsLiveCapitalAuthority).toBe(false)
      expect(scored.xenonShadowDay.parity.v59StrongRollingWinnerProtectChallenger?.challengerId).toBe(
        'xenon-v59-jev-strong-rolling-1x-winner-protect-shadow',
      )
      expect(scored.xenonShadowDay.parity.v59StrongRollingWinnerProtectChallenger?.grantsLiveCapitalAuthority).toBe(
        false,
      )
      expect(scored.xenonShadowDay.parity.v59RetireRollingWinnerProtectChallenger?.challengerId).toBe(
        'xenon-v59-jev-retire-rolling-winner-protect-shadow',
      )
      expect(scored.xenonShadowDay.parity.v59RetireRollingWinnerProtectChallenger?.grantsLiveCapitalAuthority).toBe(
        false,
      )
      expect(scored.xenonShadowDay.parity.v59AllocEdgePureChallenger?.challengerId).toBe(
        'xenon-v59-jev-alloc-edge-pure-shadow',
      )
      expect(scored.xenonShadowDay.parity.v59AllocEdgePureChallenger?.grantsLiveCapitalAuthority).toBe(false)
      expect(scored.xenonShadowDay.parity.v59AllocEdgeCashHurdledChallenger?.challengerId).toBe(
        'xenon-v59-jev-alloc-edge-cash-shadow',
      )
      expect(scored.xenonShadowDay.parity.v59AllocEdgeCashHurdledChallenger?.grantsLiveCapitalAuthority).toBe(false)
      expect(scored.xenonShadowDay.parity.v59ReentryGatedChallenger?.challengerId).toBe(
        'xenon-v59-jev-reentry-gated-parity',
      )
      expect(scored.xenonShadowDay.parity.v59ReentryGatedChallenger?.status).toBe('MEASURED')
    }

    if ('shadowComparison' in scored.scorecard && scored.scorecard.shadowComparison !== undefined) {
      // Only Jev-gated challengers enter scorecard.shadowComparison on v59 sessions (no no-Jev baseline).
      expect(scored.scorecard.shadowComparison.challengers.map((c) => c.challengerId)).toEqual([
        'xenon-v59-jev-alloc-edge-cash-shadow',
        'xenon-v59-jev-alloc-edge-pure-shadow',
        'xenon-v59-jev-approved-causal-control',
        'xenon-v59-jev-approved-parity',
        'xenon-v59-jev-p2-single-leg-shadow',
        'xenon-v59-jev-p2-single-leg-winner-hold-shadow',
        'xenon-v59-jev-reentry-gated-parity',
        'xenon-v59-jev-retire-rolling-winner-protect-shadow',
        'xenon-v59-jev-strong-rolling-1x-shadow',
        'xenon-v59-jev-strong-rolling-1x-winner-protect-shadow',
        'xenon-v59-jev-winner-hold-shadow',
        'xenon-v59-jev-winner-protect-shadow',
      ])
    } else {
      throw new Error('Expected shadowComparison on scored JEV_V59 scorecard')
    }

    const learned = learnXenonShadow(null, scored.xenonShadowDay!, '2026-12-22T10:20:00.000Z', 'b'.repeat(40))
    expect(learned).not.toBeNull()
    expect(learned!.report.v59PairedSummary).not.toBeNull()
    expect(learned!.report.v59PairedSummary!.pairedMeasuredSessions).toBe(1)
    expect(learned!.report.v59PairedSummary!.verdict).toBe('INSUFFICIENT_PAIRED_EVIDENCE')
    expect(learned!.report.shadowComparison.challengers.map((c) => c.challengerId)).toEqual([
      'xenon-v59-jev-alloc-edge-cash-shadow',
      'xenon-v59-jev-alloc-edge-pure-shadow',
      'xenon-v59-jev-approved-causal-control',
      'xenon-v59-jev-approved-parity',
      'xenon-v59-jev-p2-single-leg-shadow',
      'xenon-v59-jev-p2-single-leg-winner-hold-shadow',
      'xenon-v59-jev-reentry-gated-parity',
      'xenon-v59-jev-retire-rolling-winner-protect-shadow',
      'xenon-v59-jev-strong-rolling-1x-shadow',
      'xenon-v59-jev-strong-rolling-1x-winner-protect-shadow',
      'xenon-v59-jev-winner-hold-shadow',
      'xenon-v59-jev-winner-protect-shadow',
    ])

    // All-vetoed clean no-trade day -> MEASURED_NO_TRADE_V59_BLOCKED and NO_FILLS challenger.
    const tuesday = '2026-12-22'
    const allVetoedOn = async (date: AuditInput['sessions'][number]['date']) => {
      const vetoes = detLegs.map((leg, idx) =>
        makeAuditEval(`jev-${date}-${idx}`, leg.symbol, leg.side, leg.tag, leg.signalMinute, false, 'ALL_VETOED', date),
      )
      const probeDay = await runScore(
        date,
        makeXenonAuditInput(date, { entries: [], skippedEntries: [], orders: [], fills: [], jevEvaluations: vetoes }),
        reader,
        v59Protocol,
      )
      const extra = (
        probeDay.xenonShadowDay?.parity.status === 'ok'
          ? (probeDay.xenonShadowDay.parity.parity.v59ApprovalParity?.v59GatedCoverageGaps ?? [])
          : []
      )
        .filter((g) => g.startsWith('GATED_MISSING_JEV_EVALUATION:'))
        .map((g, i) => {
          const [, symbol, side, tag, minuteStr] = g.split(':')
          return makeAuditEval(
            `jev-${date}-gated-${i}`,
            symbol!,
            side as 'LONG' | 'SHORT',
            tag!,
            Number(minuteStr!.slice(1)),
            false,
            'ALL_VETOED',
            date,
          )
        })
      return runScore(
        date,
        makeXenonAuditInput(date, {
          entries: [],
          skippedEntries: [],
          orders: [],
          fills: [],
          jevEvaluations: [...vetoes, ...extra],
        }),
        reader,
        v59Protocol,
      )
    }
    const allVetoedScore = await allVetoedOn(tuesday)
    expect(allVetoedScore.xenonShadowDay?.parity.status).toBe('ok')
    if (allVetoedScore.xenonShadowDay?.parity.status === 'ok') {
      expect(allVetoedScore.xenonShadowDay.parity.parity.v59ApprovalParity?.sessionClassification).toBe(
        'MEASURED_NO_TRADE_V59_BLOCKED',
      )
      expect(allVetoedScore.xenonShadowDay.parity.v59ApprovedChallenger?.status).toBe('NO_FILLS')
      expect(allVetoedScore.xenonShadowDay.parity.v59ApprovedChallenger?.netPnlMicros).toBe('0')
      expect(allVetoedScore.xenonShadowDay.parity.v59CausalControlChallenger?.status).toBe('NO_FILLS')
      expect(allVetoedScore.xenonShadowDay.parity.v59CausalControlChallenger?.netPnlMicros).toBe('0')
      expect(allVetoedScore.xenonShadowDay.parity.v59P2SingleLegChallenger?.status).toBe('NO_FILLS')
      expect(allVetoedScore.xenonShadowDay.parity.v59P2SingleLegChallenger?.netPnlMicros).toBe('0')
      expect(allVetoedScore.xenonShadowDay.parity.v59WinnerHoldChallenger?.status).toBe('NO_FILLS')
      expect(allVetoedScore.xenonShadowDay.parity.v59WinnerHoldChallenger?.netPnlMicros).toBe('0')
      expect(allVetoedScore.xenonShadowDay.parity.v59WinnerProtectChallenger?.status).toBe('NO_FILLS')
      expect(allVetoedScore.xenonShadowDay.parity.v59WinnerProtectChallenger?.netPnlMicros).toBe('0')
      expect(allVetoedScore.xenonShadowDay.parity.v59P2SingleLegWinnerHoldChallenger?.status).toBe('NO_FILLS')
      expect(allVetoedScore.xenonShadowDay.parity.v59P2SingleLegWinnerHoldChallenger?.netPnlMicros).toBe('0')
      expect(allVetoedScore.xenonShadowDay.parity.v59StrongRollingChallenger?.status).toBe('NO_FILLS')
      expect(allVetoedScore.xenonShadowDay.parity.v59StrongRollingChallenger?.netPnlMicros).toBe('0')
      expect(allVetoedScore.xenonShadowDay.parity.v59StrongRollingWinnerProtectChallenger?.status).toBe('NO_FILLS')
      expect(allVetoedScore.xenonShadowDay.parity.v59StrongRollingWinnerProtectChallenger?.netPnlMicros).toBe('0')
      expect(allVetoedScore.xenonShadowDay.parity.v59RetireRollingWinnerProtectChallenger?.status).toBe('NO_FILLS')
      expect(allVetoedScore.xenonShadowDay.parity.v59RetireRollingWinnerProtectChallenger?.netPnlMicros).toBe('0')
      expect(allVetoedScore.xenonShadowDay.parity.v59AllocEdgePureChallenger?.status).toBe('NO_FILLS')
      expect(allVetoedScore.xenonShadowDay.parity.v59AllocEdgePureChallenger?.netPnlMicros).toBe('0')
      expect(allVetoedScore.xenonShadowDay.parity.v59AllocEdgeCashHurdledChallenger?.status).toBe('NO_FILLS')
      expect(allVetoedScore.xenonShadowDay.parity.v59AllocEdgeCashHurdledChallenger?.netPnlMicros).toBe('0')
      expect(allVetoedScore.xenonShadowDay.parity.v59ReentryGatedChallenger?.status).toBe('NO_FILLS')
      expect(allVetoedScore.xenonShadowDay.parity.v59ReentryGatedChallenger?.netPnlMicros).toBe('0')
    }

    const pairedTwoDay = learnXenonShadow(
      learned!.track,
      allVetoedScore.xenonShadowDay!,
      '2026-12-23T10:20:00.000Z',
      'd'.repeat(40),
    )
    expect(pairedTwoDay).not.toBeNull()
    const suiteIds = new Set([
      'xenon-v59-jev-approved-causal-control',
      'xenon-v59-jev-p2-single-leg-shadow',
      'xenon-v59-jev-winner-hold-shadow',
      'xenon-v59-jev-p2-single-leg-winner-hold-shadow',
      'xenon-v59-jev-strong-rolling-1x-shadow',
      'xenon-v59-jev-strong-rolling-1x-winner-protect-shadow',
      'xenon-v59-jev-retire-rolling-winner-protect-shadow',
    ])
    const suiteRows = pairedTwoDay!.report.shadowComparison.challengers.filter((c) => suiteIds.has(c.challengerId))
    expect(suiteRows).toHaveLength(7)
    for (const row of suiteRows) {
      expect(row.matchedSessions).toBe(suiteRows[0]!.matchedSessions)
      expect(row.incompleteSessions).toBe(suiteRows[0]!.incompleteSessions)
      expect(row.cumulativeLiveNetMicros).toBe(suiteRows[0]!.cumulativeLiveNetMicros)
    }
    // AllocEdge pair stays isolated from the legacy suite so an unpaired F3 counterfactual gap
    // on Day 1 never poisons the legacy/strong-rolling/retire-rolling arms.
    const allocEdgeIds = new Set(['xenon-v59-jev-alloc-edge-cash-shadow', 'xenon-v59-jev-alloc-edge-pure-shadow'])
    const allocEdgeRows = pairedTwoDay!.report.shadowComparison.challengers.filter((c) =>
      allocEdgeIds.has(c.challengerId),
    )
    expect(allocEdgeRows).toHaveLength(2)
    expect(allocEdgeRows[0]!.matchedSessions).toBe(allocEdgeRows[1]!.matchedSessions)
    expect(allocEdgeRows[0]!.incompleteSessions).toBe(allocEdgeRows[1]!.incompleteSessions)
    expect(allocEdgeRows[0]!.cumulativeLiveNetMicros).toBe(allocEdgeRows[1]!.cumulativeLiveNetMicros)

    expect(pairedTwoDay!.report.v59PairedSummary).toMatchObject({
      pairedMeasuredSessions: 2,
      pairedMeasuredSessionsSinceLastGap: 2,
      partialOrIncompleteSessions: 0,
    })
    expect(learned!.report.nextOpen).toBe(at(tuesday, '14:30'))
    const wed = (await allVetoedOn('2026-12-23')).xenonShadowDay!
    const resume = (track: NonNullable<typeof learned>['track']) =>
      learnXenonShadow(track, wed, '2026-12-24T10:20:00.000Z', 'e'.repeat(40))!.report.v59PairedSummary
    // No settlement at all on Tuesday. Retain Monday's P&L, but do not bridge the missed session.
    const afterGap = resume(learned!.track)
    expect(afterGap).toMatchObject({
      totalSessions: 3,
      pairedMeasuredSessions: 2,
      pairedMeasuredSessionsSinceLastGap: 1,
      partialOrIncompleteSessions: 1,
      cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros:
        pairedTwoDay!.report.v59PairedSummary!.cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros,
    })
    // Tuesday was measured but its next-open calendar was unavailable. No invented missing day.
    expect(resume(pairedTwoDay!.track)).toMatchObject({
      totalSessions: 3,
      pairedMeasuredSessions: 3,
      pairedMeasuredSessionsSinceLastGap: 1,
      partialOrIncompleteSessions: 0,
    })
    const { contentHash: _hash, ...second } = allVetoedScore.xenonShadowDay!
    const first = scored.xenonShadowDay!
    if (first.parity.status !== 'ok' || second.parity.status !== 'ok') throw new Error('Expected both parity days')
    // Even validly hashed observations must refer to one session.
    for (const stale of [
      { ...second, parity: { ...second.parity, parity: first.parity.parity } },
      { ...second, liveSession: first.liveSession },
      { ...second, parity: { ...second.parity, v59ReentryGatedChallenger: first.parity.v59ReentryGatedChallenger! } },
    ]) {
      const day = { ...stale, contentHash: Result.getOrThrow(canonicalHashV1Result(stale)) }
      expect(learnXenonShadow(null, day, '2026-12-23T10:20:00.000Z', 'c'.repeat(40))).toBeNull()
    }
    const unavailable = await runScore(
      tuesday,
      makeXenonAuditInput(tuesday, { entries: [], skippedEntries: [], orders: [], fills: [] }),
      { ...reader, readOneMinBars: () => Effect.fail('no bars') },
      v59Protocol,
    )
    const partial = learnXenonShadow(
      learned!.track,
      unavailable.xenonShadowDay!,
      '2026-12-23T10:20:00.000Z',
      'd'.repeat(40),
    )
    expect(partial!.report.v59PairedSummary).toMatchObject({
      totalSessions: 2,
      pairedMeasuredSessions: 1,
      partialOrIncompleteSessions: 1,
      verdict: 'INSUFFICIENT_PAIRED_EVIDENCE',
    })

    // Missing suite receipts do not invalidate a separately measured approval.
    const legacyObs = learned!.track.observations.map((obs) => {
      const { contentHash: _old, ...rest } = obs
      const material = {
        ...rest,
        challengers: obs.challengers.filter((c) => c.challengerId === 'xenon-v59-jev-approved-parity'),
      }
      return { ...material, contentHash: Result.getOrThrow(canonicalHashV1Result(material)) }
    })
    const legacyTrack = {
      ...learned!.track,
      observations: legacyObs,
      historyHash: Result.getOrThrow(canonicalHashV1Result(legacyObs)),
    }
    const resumed = learnXenonShadow(
      legacyTrack,
      allVetoedScore.xenonShadowDay!,
      '2026-12-23T10:20:00.000Z',
      'c'.repeat(40),
    )
    expect(resumed).not.toBeNull()
    expect(resumed!.track.observations).toHaveLength(2)

    // A partial suite cannot contribute to only two of its four arms.
    const twoArmIds = new Set([
      'xenon-v59-jev-approved-parity',
      'xenon-v59-jev-approved-causal-control',
      'xenon-v59-jev-winner-hold-shadow',
    ])
    const legacyTwoArmObs = learned!.track.observations.map((obs) => {
      const { contentHash: _old, ...rest } = obs
      const material = {
        ...rest,
        challengers: obs.challengers.filter((c) => twoArmIds.has(c.challengerId)),
      }
      return { ...material, contentHash: Result.getOrThrow(canonicalHashV1Result(material)) }
    })
    const legacyTwoArmTrack = {
      ...learned!.track,
      observations: legacyTwoArmObs,
      historyHash: Result.getOrThrow(canonicalHashV1Result(legacyTwoArmObs)),
    }
    const resumedTwoArm = learnXenonShadow(
      legacyTwoArmTrack,
      allVetoedScore.xenonShadowDay!,
      '2026-12-23T10:20:00.000Z',
      'e'.repeat(40),
    )
    expect(resumedTwoArm).not.toBeNull()
    expect(resumedTwoArm!.track.observations).toHaveLength(2)
    const twoArmById = new Map(resumedTwoArm!.report.shadowComparison.challengers.map((c) => [c.challengerId, c]))
    expect(twoArmById.get('xenon-v59-jev-approved-parity')?.matchedSessions).toBe(2)
    expect(twoArmById.get('xenon-v59-jev-approved-parity')?.incompleteSessions).toBe(0)
    expect(twoArmById.get('xenon-v59-jev-reentry-gated-parity')?.matchedSessions).toBe(1)
    expect(twoArmById.get('xenon-v59-jev-reentry-gated-parity')?.incompleteSessions).toBe(1)
    const day2LiveNet = BigInt(allVetoedScore.xenonShadowDay!.liveSession.metrics.netRealizedMicros!).toString()
    for (const id of suiteIds) {
      const row = twoArmById.get(id)
      expect(row?.matchedSessions).toBe(1)
      expect(row?.incompleteSessions).toBe(1)
      expect(row?.cumulativeLiveNetMicros).toBe(day2LiveNet)
      expect(row?.cumulativeChallengerNetMicros).toBe('0')
    }
  })

  test('scorePaperDay and learnXenonShadow resolve consistent reconciled-basket sig=1->2 re-evaluations cleanly across all 9 challengers', async () => {
    const day = '2026-12-23'
    const panel = makePanel(390)
    const history = makeHistory()
    const reader = {
      readPriorHistory: () => Effect.succeed(history),
      readOneMinBars: () => Effect.succeed(panel),
    }
    const v59Protocol = jevPrograms.JEV_V59.strategyProtocol
    const probe = await runScore(
      day,
      makeXenonAuditInput(day, { entries: [], skippedEntries: [], orders: [], fills: [], jevEvaluations: [] }),
      reader,
      v59Protocol,
    )
    expect(probe.xenonShadowDay?.parity.status).toBe('ok')
    const detLegs =
      probe.xenonShadowDay?.parity.status === 'ok' ? probe.xenonShadowDay.parity.parity.theoreticalLegs : []
    expect(detLegs.length).toBeGreaterThan(0)
    const openMs = Date.parse(at(day, '14:30'))
    const makeAuditEval = (
      id: string,
      symbol: string,
      side: 'LONG' | 'SHORT',
      tag: string,
      signalMinute: number,
      delayMs: number,
    ) => {
      const barCloseMs = openMs + (signalMinute + 1) * 60_000
      return {
        id,
        cycleId: `${day}-cycle-${signalMinute}`,
        decisionHash: `hash-${id}`,
        decisionStatus: 'PLANNED' as const,
        symbol,
        side: side === 'LONG' ? OrderSide.Buy : OrderSide.Sell,
        xenonTag: tag as NonNullable<AuditInput['sessions'][number]['jevEvaluations']>[number]['xenonTag'],
        admissionMode: 'VETO_ONLY' as const,
        usable: true,
        activeAdmitted: true,
        activeReason: null,
        convictionAdmitted: false,
        convictionReason: 'CONVICTION_FILTER',
        basketDroppedReason: null,
        barCloseAt: new Date(barCloseMs).toISOString(),
        decidedAt: new Date(barCloseMs + delayMs).toISOString(),
      }
    }
    const evals = detLegs.flatMap((leg, idx) => [
      makeAuditEval(`ov-${idx}-s1`, leg.symbol, leg.side, leg.tag, leg.signalMinute, 4_140),
      makeAuditEval(`ov-${idx}-s2`, leg.symbol, leg.side, leg.tag, leg.signalMinute + 1, 3_840),
    ])
    const audit = makeXenonAuditInput(day, {
      entries: [],
      skippedEntries: [],
      orders: [],
      fills: [],
      jevEvaluations: evals,
    })
    const delayed = await runScore(day, audit, reader, v59Protocol)
    const parity = delayed.xenonShadowDay!.parity
    if (parity.status !== 'ok') throw new Error('Missing parity evidence')
    expect(parity.v59ApprovedChallenger?.status).toBe('MEASURED')
    const precise = evals.map((ev) => ({
      ...ev,
      decidedAt: ev.barCloseAt.replace('.000Z', '.000000001Z'),
    }))
    const exact = await runScore(
      day,
      makeXenonAuditInput(day, { entries: [], skippedEntries: [], orders: [], fills: [], jevEvaluations: precise }),
      reader,
      v59Protocol,
    )
    const track = exact.xenonShadowDay!.parity
    if (track.status !== 'ok') throw new Error('Missing precise parity evidence')
    expect(track.v59ApprovedChallenger?.status).toBe('MEASURED')
    expect(track.parity.v59ApprovalParity!.v59GatedTrajectoryLegs).toEqual(
      parity.parity.v59ApprovalParity!.v59GatedTrajectoryLegs,
    )
    // The m150 trade exits at m301 in the causal arms. A fresh m315 signal lacks an evaluation.
    expect(parity.v59CausalControlChallenger?.status).toBe('INCOMPLETE')
    expect(parity.v59CausalControlChallenger?.netPnlMicros).toBeNull()
    // With the m150 decision first approved during grace, both paths need the m315 evaluation.
    const complete = evals.filter((ev) => ev.cycleId !== `${day}-cycle-150`)
    for (const leg of detLegs.filter((leg) => leg.signalMinute === 150)) {
      complete.push(makeAuditEval(`fresh-${leg.symbol}`, leg.symbol, leg.side, leg.tag, 315, 4_140))
    }
    const scored = await runScore(
      day,
      makeXenonAuditInput(day, { entries: [], skippedEntries: [], orders: [], fills: [], jevEvaluations: complete }),
      reader,
      v59Protocol,
    )
    expect(scored.xenonShadowDay?.parity.status).toBe('ok')
    if (scored.xenonShadowDay?.parity.status === 'ok') {
      const p = scored.xenonShadowDay.parity
      expect(p.parity.v59ApprovalParity?.pairedEvidenceStatus).toBe('MEASURED')
      expect(p.parity.v59ApprovalParity?.v59GatedCoverageGaps).toEqual([])
      for (const c of [
        p.v59ApprovedChallenger,
        p.v59CausalControlChallenger,
        p.v59P2SingleLegChallenger,
        p.v59WinnerHoldChallenger,
        p.v59WinnerProtectChallenger,
        p.v59P2SingleLegWinnerHoldChallenger,
        p.v59StrongRollingChallenger,
        p.v59StrongRollingWinnerProtectChallenger,
        p.v59RetireRollingWinnerProtectChallenger,
        p.v59AllocEdgePureChallenger,
        p.v59AllocEdgeCashHurdledChallenger,
        p.v59ReentryGatedChallenger,
      ]) {
        expect(c?.status === 'MEASURED' || c?.status === 'NO_FILLS').toBe(true)
      }
    }
    const learned = learnXenonShadow(null, scored.xenonShadowDay!, '2026-12-24T10:20:00.000Z', 'f'.repeat(40))
    expect(learned).not.toBeNull()
    expect(learned!.report.v59PairedSummary?.pairedMeasuredSessions).toBe(1)
    expect(learned!.report.v59PairedSummary?.partialOrIncompleteSessions).toBe(0)
  })

  test('decouples sparse IEX signal bars from complete SIP execution bars and fails closed on embargo or SIP errors', async () => {
    const monday = '2026-12-21'
    const history = makeHistory()
    const sparseIex = makePanel(390, 'NVDA', 15)
    const completeSip = makePanel(390)

    // 1. Sparse IEX active bar + complete SIP execution bar -> MEASURED and ready shadowSession.
    const measured = await runScore(monday, makeXenonAuditInput(monday), {
      readPriorHistory: () => Effect.succeed(history),
      readOneMinBars: () => Effect.succeed(sparseIex),
      readExecutionOneMinBars: () => Effect.succeed(completeSip),
    })
    expect(measured.xenonShadowDay?.parity.status).toBe('ok')
    if (measured.xenonShadowDay?.parity.status === 'ok') {
      const parity = measured.xenonShadowDay.parity.parity
      expect(parity.status).toBe('MEASURED')
      expect(parity.marketDataCoverage.signal.feed).toBe('iex')
      expect(parity.marketDataCoverage.signal.missingBars).toBe(1)
      expect(parity.marketDataCoverage.execution.feed).toBe('sip')
      expect(parity.marketDataCoverage.execution.missingBars).toBe(0)
      expect(parity.gapAttribution.primaryBottleneck).toBe('NONE')
    }
    expect(measured.xenonShadowDay?.shadowSession.status).toBe('ready')
    expect(
      measured.xenonShadowDay?.selfLearningFeedback.signals.some((s) => s.code === 'XENON_COVERAGE_BOTTLENECK'),
    ).toBe(false)

    // 2. SIP embargo (null) -> unavailable parity and blocked compounding.
    const embargoed = await runScore(monday, makeXenonAuditInput(monday), {
      readPriorHistory: () => Effect.succeed(history),
      readOneMinBars: () => Effect.succeed(completeSip),
      readExecutionOneMinBars: () => Effect.succeed(null),
    })
    expect(embargoed.xenonShadowDay?.parity).toEqual({ status: 'unavailable', reason: 'execution-bars:sip-embargo' })
    expect(embargoed.xenonShadowDay?.shadowSession.status).toBe('blocked')

    // 3. SIP HTTP 503 error -> unavailable parity with sanitized error reason.
    const sipFailed = await runScore(monday, makeXenonAuditInput(monday), {
      readPriorHistory: () => Effect.succeed(history),
      readOneMinBars: () => Effect.succeed(completeSip),
      readExecutionOneMinBars: () =>
        Effect.fail({ _tag: 'IntradayShadowMarketError', stage: 'bars', status: 503, message: 'boom' }),
    })
    expect(sipFailed.xenonShadowDay?.parity).toEqual({ status: 'unavailable', reason: 'execution-bars:bars:http-503' })
    expect(sipFailed.xenonShadowDay?.shadowSession.status).toBe('blocked')

    // 4. Missing active bar in SIP execution panel -> still fails closed INCOMPLETE and emits XENON_COVERAGE_BOTTLENECK.
    const sparseSip = makePanel(390, 'NVDA', 15)
    const incomplete = await runScore(monday, makeXenonAuditInput(monday), {
      readPriorHistory: () => Effect.succeed(history),
      readOneMinBars: () => Effect.succeed(completeSip),
      readExecutionOneMinBars: () => Effect.succeed(sparseSip),
    })
    expect(incomplete.xenonShadowDay?.parity.status).toBe('ok')
    if (incomplete.xenonShadowDay?.parity.status === 'ok') {
      expect(incomplete.xenonShadowDay.parity.parity.status).toBe('INCOMPLETE')
      expect(incomplete.xenonShadowDay.parity.parity.gapAttribution.primaryBottleneck).toBe('ACTIVE_EXECUTION_BARS')
    }
    expect(incomplete.xenonShadowDay?.shadowSession.status).toBe('blocked')
    expect(incomplete.xenonShadowDay?.selfLearningFeedback.signals).toContainEqual(
      expect.objectContaining({
        code: 'XENON_COVERAGE_BOTTLENECK',
        subject: `${monday}:ACTIVE_EXECUTION_BARS`,
      }),
    )
  })
})
