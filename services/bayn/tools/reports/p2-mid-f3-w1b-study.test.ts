import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { NodeFileSystem } from '@effect/platform-node'
import { Effect, Result } from 'effect'

import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import { quantityScale } from '@/src/quantity'
import type { AuditInput as LiveProfitabilityAuditInput } from '@/tools/reports/live-profitability/evidence'
import {
  assertOutputPathOutsideRepo,
  buildSleeveAttributionReport,
  classifyEntrySleeve,
  deduplicateInferenceQuoteRows,
  newYorkMinuteOfDay,
  parseStudyArguments,
  renderSleeveStudyJson,
  renderSleeveStudyMarkdown,
  runSleeveStudy,
  STUDY_INPUT_SCHEMA_VERSION,
  studyInputFromAuditInput,
  type RawInferenceQuoteRow,
  type SleeveStudyInput,
  type StudyFill,
  type StudyInferenceCall,
} from './p2-mid-f3-w1b-study'

const sharesAtoms = (shares: number): string => (BigInt(shares) * quantityScale).toString()
const priceAtoms = (dollars: number): string => Math.round(dollars * 1_000_000_000).toString()

const makeFill = (input: {
  readonly id: string
  readonly orderId: string
  readonly symbol: string
  readonly side: OrderSide
  readonly at: string
  readonly shares: number
  readonly priceUsd: number
  readonly realizedMicros: string | null
}): StudyFill => ({
  id: input.id,
  orderId: input.orderId,
  symbol: input.symbol,
  side: input.side,
  at: input.at,
  quantityAtoms: sharesAtoms(input.shares),
  priceAtoms: priceAtoms(input.priceUsd),
  realizedMicros: input.realizedMicros,
})

const buildFixtureInput = (): SleeveStudyInput => ({
  schemaVersion: STUDY_INPUT_SCHEMA_VERSION,
  sessions: [
    {
      // 2027-01-05 is EST (UTC-5): 09:30 ET = 14:30Z, 10:05 ET = 15:05Z, 12:30 ET = 17:30Z
      date: '2027-01-05',
      sessionOpenAt: '2027-01-05T14:30:00.000Z',
      entries: [
        {
          id: 'e-f1',
          symbol: 'NVDA',
          side: OrderSide.Buy,
          xenonTag: 'F1_DIR_SEMI',
          originatingMinute: 4, // 09:34 ET (< 10:05)
          entryAt: '2027-01-05T14:34:00.000Z',
          filled: true,
          fills: [
            makeFill({
              id: 'f-f1-buy',
              orderId: 'o-f1-buy',
              symbol: 'NVDA',
              side: OrderSide.Buy,
              at: '2027-01-05T14:34:05.000Z',
              shares: 100,
              priceUsd: 100,
              realizedMicros: '0',
            }),
            makeFill({
              id: 'f-f1-sell',
              orderId: 'o-f1-sell',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              at: '2027-01-05T16:33:00.000Z',
              shares: 100,
              priceUsd: 102,
              realizedMicros: '200000000', // +$200.00
            }),
          ],
        },
        {
          id: 'e-f3-w1a',
          symbol: 'AMD',
          side: OrderSide.Buy,
          xenonTag: 'F3_W1A_L',
          originatingMinute: 8, // 09:38 ET (< 10:05)
          entryAt: '2027-01-05T14:38:00.000Z',
          filled: true,
          fills: [
            makeFill({
              id: 'f-f3a-buy',
              orderId: 'o-f3a-buy',
              symbol: 'AMD',
              side: OrderSide.Buy,
              at: '2027-01-05T14:38:05.000Z',
              shares: 100,
              priceUsd: 100,
              realizedMicros: '0',
            }),
            makeFill({
              id: 'f-f3a-sell',
              orderId: 'o-f3a-sell',
              symbol: 'AMD',
              side: OrderSide.Sell,
              at: '2027-01-05T16:37:00.000Z',
              shares: 100,
              priceUsd: 101,
              realizedMicros: '100000000', // +$100.00
            }),
          ],
        },
        {
          id: 'e-f3-w1b',
          symbol: 'IWM',
          side: OrderSide.Buy,
          xenonTag: 'F3_W1B_ETF',
          originatingMinute: 15, // 09:45 ET (< 10:05)
          entryAt: '2027-01-05T14:45:00.000Z',
          filled: true,
          fills: [
            makeFill({
              id: 'f-f3b-buy',
              orderId: 'o-f3b-buy',
              symbol: 'IWM',
              side: OrderSide.Buy,
              at: '2027-01-05T14:45:05.000Z',
              shares: 100,
              priceUsd: 200,
              realizedMicros: '0',
            }),
            makeFill({
              id: 'f-f3b-sell',
              orderId: 'o-f3b-sell',
              symbol: 'IWM',
              side: OrderSide.Sell,
              at: '2027-01-05T16:15:00.000Z',
              shares: 100,
              priceUsd: 199.5,
              realizedMicros: '-50000000', // -$50.00
            }),
          ],
        },
        {
          id: 'e-p2-mid-morning',
          symbol: 'QQQ',
          side: OrderSide.Buy,
          xenonTag: 'P2_MID_ETF',
          originatingMinute: 60, // 10:30 ET (10:05-12:30)
          entryAt: '2027-01-05T15:30:00.000Z',
          filled: true,
          fills: [
            makeFill({
              id: 'f-p2m-buy',
              orderId: 'o-p2m-buy',
              symbol: 'QQQ',
              side: OrderSide.Buy,
              at: '2027-01-05T15:30:05.000Z',
              shares: 100,
              priceUsd: 500,
              realizedMicros: '0',
            }),
            makeFill({
              id: 'f-p2m-sell',
              orderId: 'o-p2m-sell',
              symbol: 'QQQ',
              side: OrderSide.Sell,
              at: '2027-01-05T17:59:00.000Z',
              shares: 100,
              priceUsd: 499.2,
              realizedMicros: '-80000000', // -$80.00
            }),
          ],
        },
        {
          id: 'e-p2-afternoon',
          symbol: 'SMH',
          side: OrderSide.Buy,
          xenonTag: 'P2_MID_SEMI',
          originatingMinute: 180, // 12:30 ET (>= 12:30)
          entryAt: '2027-01-05T17:30:00.000Z',
          filled: true,
          fills: [
            makeFill({
              id: 'f-p2a-buy',
              orderId: 'o-p2a-buy',
              symbol: 'SMH',
              side: OrderSide.Buy,
              at: '2027-01-05T17:30:05.000Z',
              shares: 100,
              priceUsd: 250,
              realizedMicros: '0',
            }),
            makeFill({
              id: 'f-p2a-sell',
              orderId: 'o-p2a-sell',
              symbol: 'SMH',
              side: OrderSide.Sell,
              at: '2027-01-05T19:59:00.000Z',
              shares: 100,
              priceUsd: 250.9,
              realizedMicros: '90000000', // +$90.00
            }),
          ],
        },
      ],
      inferenceCalls: [
        {
          requestId: 'req-f1',
          at: '2027-01-05T14:34:00.000Z',
          xenonTag: 'F1_DIR_SEMI',
          model: 'jev-1.16.0',
          purpose: 'ENTRY',
          inputTokens: '1000000', // 1M tokens -> $0.042 = 42,000 micros
          outputTokens: '500',
        },
        {
          requestId: 'req-f3b',
          at: '2027-01-05T14:45:00.000Z',
          xenonTag: 'F3_W1B_ETF',
          model: 'jev-1.16.0',
          purpose: 'ENTRY',
          inputTokens: '500000', // 0.5M tokens -> $0.021 = 21,000 micros
          outputTokens: '250',
        },
        {
          requestId: 'req-p2-mid',
          at: '2027-01-05T15:30:00.000Z',
          xenonTag: 'P2_MID_ETF',
          model: 'jev-1.16.0',
          purpose: 'ENTRY',
          inputTokens: '2000000', // 2M tokens -> $0.084 = 84,000 micros
          outputTokens: '1000',
        },
        {
          requestId: 'req-p2-aft',
          at: '2027-01-05T17:30:00.000Z',
          xenonTag: 'P2_MID_SEMI',
          model: 'jev-1.16.0',
          purpose: 'ENTRY',
          inputTokens: '1000000', // 1M tokens -> $0.042 = 42,000 micros
          outputTokens: '500',
        },
      ],
    },
  ],
})

const buildLiveAuditFixture = (options?: { readonly standaloneExit?: boolean }): LiveProfitabilityAuditInput => ({
  schemaVersion: 'bayn.live-profitability-evidence.v3',
  sessions: [
    {
      date: '2027-01-05',
      dayStartAt: '2027-01-05T00:00:00.000Z',
      asOf: '2027-01-05T21:00:00.000Z',
      calendar: { openAt: '2027-01-05T14:30:00.000Z', closeAt: '2027-01-05T21:00:00.000Z' },
      expectedSession: null,
      openingEquityMicros: '100000000000',
      positionMarks: [],
      openingPositions: [],
      reconciliation: null,
      entries: [
        {
          id: 'entry-f1',
          sleeve: 'JEV_V60',
          symbol: 'NVDA',
          side: OrderSide.Buy,
          quantityAtoms: sharesAtoms(100),
          signalMicros: '100000000',
          referenceMicros: '100000000',
          holdMinutes: 119,
          xenonTag: 'F1_DIR_SEMI',
          originatingMinute: 4,
          barCloseAt: '2027-01-05T14:34:00.000Z',
          decidedAt: '2027-01-05T14:34:02.000Z',
        },
        {
          id: 'entry-f3b',
          sleeve: 'JEV_V60',
          symbol: 'IWM',
          side: OrderSide.Buy,
          quantityAtoms: sharesAtoms(100),
          signalMicros: '200000000',
          referenceMicros: '200000000',
          holdMinutes: 90,
          xenonTag: 'F3_W1B_ETF',
          originatingMinute: 15,
          barCloseAt: '2027-01-05T14:45:00.000Z',
          decidedAt: '2027-01-05T14:45:02.000Z',
        },
      ],
      jevEvaluations: [
        {
          id: 'eval-f1',
          cycleId: 'cycle-f1',
          decisionHash: 'dec-f1',
          decisionStatus: 'PLANNED',
          symbol: 'NVDA',
          side: OrderSide.Buy,
          xenonTag: 'F1_DIR_SEMI',
          admissionMode: 'VETO_ONLY',
          usable: true,
          activeAdmitted: true,
          activeReason: null,
          convictionAdmitted: true,
          convictionReason: null,
          basketDroppedReason: null,
          barCloseAt: '2027-01-05T14:34:00.000Z',
          decidedAt: '2027-01-05T14:34:02.000Z',
          requestHash: 'req-hash-f1',
        },
        {
          id: 'eval-f3b',
          cycleId: 'cycle-f3b',
          decisionHash: 'dec-f3b',
          decisionStatus: 'PLANNED',
          symbol: 'IWM',
          side: OrderSide.Buy,
          xenonTag: 'F3_W1B_ETF',
          admissionMode: 'VETO_ONLY',
          usable: true,
          activeAdmitted: true,
          activeReason: null,
          convictionAdmitted: true,
          convictionReason: null,
          basketDroppedReason: null,
          barCloseAt: '2027-01-05T14:45:00.000Z',
          decidedAt: '2027-01-05T14:45:02.000Z',
          requestHash: 'req-hash-f3b',
        },
      ],
      orders: [
        {
          id: 'ord-f1-entry',
          entryId: 'entry-f1',
          parentId: null,
          symbol: 'NVDA',
          side: OrderSide.Buy,
          type: OrderType.Limit,
          status: OrderStatus.Filled,
          quantityAtoms: sharesAtoms(100),
          limitMicros: '100050000',
          stopMicros: null,
          exitReferenceMicros: null,
          openedAt: '2027-01-05T14:34:02.000Z',
          terminalAt: '2027-01-05T14:34:03.000Z',
          protective: false,
        },
        {
          id: 'ord-f1-exit',
          entryId: null,
          parentId: options?.standaloneExit === true ? null : 'ord-f1-entry',
          symbol: 'NVDA',
          side: OrderSide.Sell,
          type: OrderType.Market,
          status: OrderStatus.Filled,
          quantityAtoms: sharesAtoms(100),
          limitMicros: null,
          stopMicros: null,
          exitReferenceMicros: '101500000',
          openedAt: '2027-01-05T16:33:00.000Z',
          terminalAt: '2027-01-05T16:33:01.000Z',
          protective: false,
        },
        {
          id: 'ord-f3b-entry',
          entryId: 'entry-f3b',
          parentId: null,
          symbol: 'IWM',
          side: OrderSide.Buy,
          type: OrderType.Limit,
          status: OrderStatus.Filled,
          quantityAtoms: sharesAtoms(100),
          limitMicros: '200050000',
          stopMicros: null,
          exitReferenceMicros: null,
          openedAt: '2027-01-05T14:45:02.000Z',
          terminalAt: '2027-01-05T14:45:03.000Z',
          protective: false,
        },
        {
          id: 'ord-f3b-exit',
          entryId: null,
          parentId: null, // standalone max-hold / EOD exit
          symbol: 'IWM',
          side: OrderSide.Sell,
          type: OrderType.Market,
          status: OrderStatus.Filled,
          quantityAtoms: sharesAtoms(100),
          limitMicros: null,
          stopMicros: null,
          exitReferenceMicros: '199500000',
          openedAt: '2027-01-05T16:15:00.000Z',
          terminalAt: '2027-01-05T16:15:01.000Z',
          protective: false,
        },
      ],
      fills: [
        {
          id: 'fill-f1-buy',
          orderId: 'ord-f1-entry',
          symbol: 'NVDA',
          side: OrderSide.Buy,
          at: '2027-01-05T14:34:03.000Z',
          quantityAtoms: sharesAtoms(100),
          priceAtoms: priceAtoms(100),
          feeMicros: '0',
          realizedMicros: '0',
        },
        {
          id: 'fill-f1-sell',
          orderId: 'ord-f1-exit',
          symbol: 'NVDA',
          side: OrderSide.Sell,
          at: '2027-01-05T16:33:01.000Z',
          quantityAtoms: sharesAtoms(100),
          priceAtoms: priceAtoms(101.5),
          feeMicros: '0',
          realizedMicros: '150000000', // +$150.00
        },
        {
          id: 'fill-f3b-buy',
          orderId: 'ord-f3b-entry',
          symbol: 'IWM',
          side: OrderSide.Buy,
          at: '2027-01-05T14:45:03.000Z',
          quantityAtoms: sharesAtoms(100),
          priceAtoms: priceAtoms(200),
          feeMicros: '0',
          realizedMicros: '0',
        },
        {
          id: 'fill-f3b-sell',
          orderId: 'ord-f3b-exit',
          symbol: 'IWM',
          side: OrderSide.Sell,
          at: '2027-01-05T16:15:01.000Z',
          quantityAtoms: sharesAtoms(100),
          priceAtoms: priceAtoms(199.5),
          feeMicros: '0',
          realizedMicros: '-50000000', // -$50.00
        },
      ],
      controller: [],
      market: { quotes: [], bars: [] },
      postedFeeDebitMicros: '0',
      pendingFees: 0,
      missingFillEvents: 0,
      unverifiedDecisions: 0,
    },
  ],
})

describe('#17886 2027-cost sleeve attribution study', () => {
  test('classifies DST-aware ET boundaries accurately (10:05 ET and 12:30 ET)', () => {
    expect(newYorkMinuteOfDay('2026-10-15T14:04:00.000Z')).toBe(604)
    expect(newYorkMinuteOfDay('2026-10-15T14:05:00.000Z')).toBe(605)
    expect(newYorkMinuteOfDay('2026-10-15T16:29:00.000Z')).toBe(749)
    expect(newYorkMinuteOfDay('2026-10-15T16:30:00.000Z')).toBe(750)

    expect(classifyEntrySleeve({ xenonTag: 'F3_W1B_ETF', at: '2027-01-05T15:04:00.000Z' }).sleeve).toBe(
      'OPENING_PRE_1005',
    )
    expect(classifyEntrySleeve({ xenonTag: 'P2_MID_ETF', at: '2027-01-05T15:05:00.000Z' }).sleeve).toBe(
      'MID_MORNING_P2',
    )
    expect(classifyEntrySleeve({ xenonTag: 'P2_MID_SEMI', at: '2027-01-05T17:29:00.000Z' }).sleeve).toBe(
      'MID_MORNING_P2',
    )
    expect(classifyEntrySleeve({ xenonTag: 'P2_MID_SEMI', at: '2027-01-05T17:30:00.000Z' }).sleeve).toBe('AFTERNOON_P2')
  })

  test('computes deterministic sleeve attribution, exact 2027 FINRA TAF/SEC/CAT + $0.042/M Jev costs, and counterfactual retirements', () => {
    const input = buildFixtureInput()
    const reportA = Result.getOrThrow(buildSleeveAttributionReport(input))
    const reportB = Result.getOrThrow(buildSleeveAttributionReport(input))

    expect(reportA.reportHash).toBe(reportB.reportHash)
    expect(renderSleeveStudyJson(reportA)).toBe(renderSleeveStudyJson(reportB))

    expect(reportA.feeBasis.tafSellPerShareMicros).toBe('195')
    expect(reportA.feeBasis.tafMaximumPerOrderMicros).toBe('9790000')
    expect(reportA.feeBasis.secSellBps).toBe(0.206)
    expect(reportA.feeBasis.catPerShareMicros).toBe('3')
    expect(reportA.feeBasis.jevInputMicrosPerMillionTokens).toBe('42000')
    expect(reportA.feeBasis.jevOutputMicrosPerMillionTokens).toBe('0')

    const bySleeve = new Map(reportA.sleeves.map((row) => [row.sleeve, row]))
    expect(bySleeve.get('OPENING_PRE_1005')?.grossRealizedMicros).toBe('250000000')
    expect(bySleeve.get('MID_MORNING_P2')?.grossRealizedMicros).toBe('-80000000')
    expect(bySleeve.get('AFTERNOON_P2')?.grossRealizedMicros).toBe('90000000')
    expect(bySleeve.get('UNATTRIBUTED')?.grossRealizedMicros).toBe('0')
    expect(reportA.totals.grossRealizedMicros).toBe('260000000')

    expect(bySleeve.get('OPENING_PRE_1005')?.inference2027.costMicros).toBe('63000')
    expect(bySleeve.get('MID_MORNING_P2')?.inference2027.costMicros).toBe('84000')
    expect(bySleeve.get('AFTERNOON_P2')?.inference2027.costMicros).toBe('42000')
    expect(reportA.totals.inference2027.costMicros).toBe('189000')
    expect(reportA.totals.inference2027.costPicoUsd).toBe('189000000000')

    const bySubfamily = new Map(reportA.openingSubfamilies.map((row) => [row.family, row]))
    expect(bySubfamily.get('F1')?.grossRealizedMicros).toBe('200000000')
    expect(bySubfamily.get('F3_W1A')?.grossRealizedMicros).toBe('100000000')
    expect(bySubfamily.get('F3_W1B')?.grossRealizedMicros).toBe('-50000000')

    const byScenario = new Map(reportA.counterfactuals.map((row) => [row.scenario, row]))
    expect(byScenario.get('BASELINE')?.deltaVsBaseline.netAfterAll2027CostsMicros).toBe('0')

    const retireMidMorning = byScenario.get('RETIRE_P2_MID_MORNING')!
    expect(retireMidMorning.grossRealizedMicros).toBe('340000000')
    expect(retireMidMorning.excludedEntries).toBe(1)
    expect(retireMidMorning.excludedInferenceCalls).toBe(1)
    expect(BigInt(retireMidMorning.deltaVsBaseline.netAfterAll2027CostsMicros!)).toBeGreaterThan(80_000_000n)

    const retireF3W1b = byScenario.get('RETIRE_F3_W1B')!
    expect(retireF3W1b.grossRealizedMicros).toBe('310000000')
    expect(retireF3W1b.excludedEntries).toBe(1)
    expect(retireF3W1b.excludedInferenceCalls).toBe(1)
    expect(BigInt(retireF3W1b.deltaVsBaseline.netAfterAll2027CostsMicros!)).toBeGreaterThan(50_000_000n)

    const retireMidAndF3W1b = byScenario.get('RETIRE_P2_MID_MORNING_AND_F3_W1B')!
    expect(retireMidAndF3W1b.grossRealizedMicros).toBe('390000000')
    expect(retireMidAndF3W1b.excludedEntries).toBe(2)
    expect(BigInt(retireMidAndF3W1b.deltaVsBaseline.netAfterAll2027CostsMicros!)).toBeGreaterThan(130_000_000n)

    const retireAllP2AndF3W1b = byScenario.get('RETIRE_P2_MID_AND_F3_W1B')!
    expect(retireAllP2AndF3W1b.grossRealizedMicros).toBe('300000000')
    expect(retireAllP2AndF3W1b.excludedEntries).toBe(3)

    const markdown = renderSleeveStudyMarkdown(reportA)
    expect(markdown).toContain('Opening < 10:05 (F1, F3, F3_W1B)')
    expect(markdown).toContain('Mid-morning P2 (10:05-12:30, P2_MID)')
    expect(markdown).toContain('Afternoon P2 (>= 12:30, P2_MID)')
    expect(markdown).toContain('RETIRE_P2_MID_AND_F3_W1B')
  })

  test('attributes standalone exits (entryId=null, parentId=null) via flat-to-flat inventory ownership and withholds all-cost net when audit JSON lacks inference evidence', () => {
    const auditEvidence = buildLiveAuditFixture({ standaloneExit: true })
    const report = Result.getOrThrow(buildSleeveAttributionReport(auditEvidence))

    // Standalone exits bind to F1 (+150) and F3_W1B (-50) with zero fills stranded in UNATTRIBUTED
    expect(report.totals.grossRealizedMicros).toBe('100000000')
    const opening = report.sleeves.find((row) => row.sleeve === 'OPENING_PRE_1005')!
    expect(opening.fills).toBe(4)
    expect(opening.grossRealizedMicros).toBe('100000000')
    expect(BigInt(opening.fees2027.tafMicros)).toBeGreaterThan(0n)
    expect(BigInt(opening.fees2027.secMicros)).toBeGreaterThan(0n)
    expect(report.sleeves.find((row) => row.sleeve === 'UNATTRIBUTED')?.fills).toBe(0)

    const f1 = report.openingSubfamilies.find((row) => row.family === 'F1')!
    const f3b = report.openingSubfamilies.find((row) => row.family === 'F3_W1B')!
    expect(f1.grossRealizedMicros).toBe('150000000')
    expect(f1.fills).toBe(2)
    expect(f3b.grossRealizedMicros).toBe('-50000000')
    expect(f3b.fills).toBe(2)

    // P1 fix: bayn.live-profitability-evidence.v3 without inference map MUST preserve UNAVAILABLE (never $0 complete)
    expect(report.inferenceCoverage).toBe('UNAVAILABLE')
    expect(report.totals.inference2027.coverageStatus).toBe('UNAVAILABLE')
    expect(report.totals.inference2027.complete).toBe(false)
    expect(report.totals.inference2027.costMicros).toBeNull()
    expect(report.totals.netAfter2027TradingFeesMicros).not.toBeNull()
    expect(report.totals.netAfterAll2027CostsMicros).toBeNull()
    expect(opening.inference2027.coverageStatus).toBe('UNAVAILABLE')
    expect(opening.netAfterAll2027CostsMicros).toBeNull()
    expect(renderSleeveStudyMarkdown(report)).toContain('UNAVAILABLE')
  })

  test('preserves missingFillEvents from AuditInput and withholds gross/net totals fail-closed across sleeves and counterfactuals', () => {
    const baseAudit = buildLiveAuditFixture({ standaloneExit: true })
    const incompleteAudit: LiveProfitabilityAuditInput = {
      ...baseAudit,
      sessions: [{ ...baseAudit.sessions[0]!, missingFillEvents: 2 }],
    }
    const attributedCalls = new Map<string, readonly StudyInferenceCall[]>([
      [
        '2027-01-05',
        [
          {
            requestId: 'r-f1-entry',
            requestHash: 'req-hash-f1',
            symbol: 'NVDA',
            cycleId: 'cycle-f1',
            at: '2027-01-05T14:34:00.000Z',
            model: 'jev-1.16.0',
            purpose: 'ENTRY',
            inputTokens: '1000000',
            outputTokens: '0',
          },
        ],
      ],
    ])

    const report = Result.getOrThrow(
      buildSleeveAttributionReport(studyInputFromAuditInput(incompleteAudit, attributedCalls)),
    )

    expect(report.missingFillEvents).toBe(2)
    expect(report.totals.completeGross).toBe(false)
    expect(report.totals.missingFillEvents).toBe(2)
    expect(report.totals.incompleteGrossReason).toBe('MISSING_FILL_EVENTS')
    expect(report.totals.grossRealizedMicros).toBeNull()
    expect(report.totals.netAfter2027TradingFeesMicros).toBeNull()
    expect(report.totals.netAfterAll2027CostsMicros).toBeNull()
    // Inference evidence itself was supplied and complete
    expect(report.totals.inference2027.complete).toBe(true)

    for (const row of report.sleeves) {
      expect(row.completeGross).toBe(false)
      expect(row.incompleteGrossReason).toBe('MISSING_FILL_EVENTS')
      expect(row.grossRealizedMicros).toBeNull()
      expect(row.netAfter2027TradingFeesMicros).toBeNull()
      expect(row.netAfterAll2027CostsMicros).toBeNull()
    }
    for (const row of report.openingSubfamilies) {
      expect(row.completeGross).toBe(false)
      expect(row.grossRealizedMicros).toBeNull()
      expect(row.netAfter2027TradingFeesMicros).toBeNull()
      expect(row.netAfterAll2027CostsMicros).toBeNull()
    }
    for (const row of report.counterfactuals) {
      expect(row.completeGross).toBe(false)
      expect(row.grossRealizedMicros).toBeNull()
      expect(row.netAfter2027TradingFeesMicros).toBeNull()
      expect(row.netAfterAll2027CostsMicros).toBeNull()
      expect(row.deltaVsBaseline.grossRealizedMicros).toBeNull()
      expect(row.deltaVsBaseline.netAfter2027TradingFeesMicros).toBeNull()
      expect(row.deltaVsBaseline.netAfterAll2027CostsMicros).toBeNull()
    }
    expect(renderSleeveStudyMarkdown(report)).toContain('Missing fill events**: 2')
  })

  test('deduplicates append-only inference_expense_quotes to terminal stage quotes before dropping NOT_DISPATCHED', () => {
    const base: Omit<
      RawInferenceQuoteRow,
      'quoteHash' | 'requestId' | 'usageStatus' | 'inputTokens' | 'outputTokens' | 'hasTerminalProof' | 'createdAt'
    > = {
      sessionDate: '2027-01-05',
      providerStage: 'JEV',
      cycleId: 'cycle-1',
      symbol: 'NVDA',
      requestHash: 'req-hash-1',
      model: 'jev-1.16.0',
      purpose: 'ENTRY',
      hasResolution: false,
      verified: false,
      observedAt: '2027-01-05T14:34:00.000Z',
    }
    const rows: readonly RawInferenceQuoteRow[] = [
      // Request 1: interim UNKNOWN_USAGE superseded by terminal RECEIVED_USAGE -> keep ONLY RECEIVED_USAGE
      {
        ...base,
        quoteHash: 'q1-interim',
        requestId: 'req-1',
        usageStatus: 'UNKNOWN_USAGE',
        inputTokens: null,
        outputTokens: null,
        hasTerminalProof: false,
        createdAt: '2027-01-05T14:34:01.000Z',
      },
      {
        ...base,
        quoteHash: 'q1-terminal',
        requestId: 'req-1',
        usageStatus: 'RECEIVED_USAGE',
        inputTokens: '1000000',
        outputTokens: '100',
        hasTerminalProof: true,
        createdAt: '2027-01-05T14:34:02.000Z',
      },
      // Request 2: interim UNKNOWN_USAGE superseded by terminal NOT_DISPATCHED -> drop completely (no unpriced poison!)
      {
        ...base,
        quoteHash: 'q2-interim',
        requestId: 'req-2',
        usageStatus: 'UNKNOWN_USAGE',
        inputTokens: null,
        outputTokens: null,
        hasTerminalProof: false,
        createdAt: '2027-01-05T14:34:01.000Z',
      },
      {
        ...base,
        quoteHash: 'q2-not-dispatched',
        requestId: 'req-2',
        usageStatus: 'NOT_DISPATCHED',
        inputTokens: '0',
        outputTokens: '0',
        hasTerminalProof: true,
        createdAt: '2027-01-05T14:34:02.000Z',
      },
      // Request 3: truly unresolved UNKNOWN_USAGE -> retained so complete=false fails closed
      {
        ...base,
        quoteHash: 'q3-unresolved',
        requestId: 'req-3',
        usageStatus: 'UNKNOWN_USAGE',
        inputTokens: null,
        outputTokens: null,
        hasTerminalProof: false,
        createdAt: '2027-01-05T14:34:01.000Z',
      },
    ]

    const deduped = deduplicateInferenceQuoteRows(rows)
    expect(deduped.map((row) => `${row.requestId}:${row.usageStatus}`)).toEqual([
      'req-1:RECEIVED_USAGE',
      'req-3:UNKNOWN_USAGE',
    ])
    expect(deduped[0]?.inputTokens).toBe('1000000')
  })

  test('recovers ENTRY and post-10:05 MANAGE family attribution from AuditInput and withholds family inference savings when any call stays unattributed', () => {
    const auditEvidence = buildLiveAuditFixture({ standaloneExit: true })
    // 1. Fully attributable calls: F1 entry (via requestHash), F3_W1B entry (via cycleId+symbol), and post-10:05 MANAGE call on open NVDA F1 position!
    const attributedCalls = new Map<string, readonly StudyInferenceCall[]>([
      [
        '2027-01-05',
        [
          {
            requestId: 'r-f1-entry',
            requestHash: 'req-hash-f1',
            symbol: 'NVDA',
            cycleId: 'cycle-f1',
            at: '2027-01-05T14:34:00.000Z',
            model: 'jev-1.16.0',
            purpose: 'ENTRY',
            inputTokens: '1000000', // $0.042
            outputTokens: '0',
          },
          {
            requestId: 'r-f3b-entry',
            symbol: 'IWM',
            cycleId: 'cycle-f3b',
            at: '2027-01-05T14:45:00.000Z',
            model: 'jev-1.16.0',
            purpose: 'ENTRY',
            inputTokens: '500000', // $0.021
            outputTokens: '0',
          },
          {
            // 10:45 ET (15:45Z) MANAGE call on NVDA while holding F1_DIR_SEMI opened at 09:34 ET -> must attribute to F1/OPENING_PRE_1005, NOT MID_MORNING_P2!
            requestId: 'r-f1-manage',
            symbol: 'NVDA',
            at: '2027-01-05T15:45:00.000Z',
            model: 'jev-1.16.0',
            purpose: 'MANAGE',
            inputTokens: '1000000', // $0.042
            outputTokens: '0',
          },
        ],
      ],
    ])

    const attributedReport = Result.getOrThrow(
      buildSleeveAttributionReport(studyInputFromAuditInput(auditEvidence, attributedCalls)),
    )
    expect(attributedReport.unattributedInferenceCalls).toBe(0)
    expect(attributedReport.sleeves.find((row) => row.sleeve === 'MID_MORNING_P2')?.inference2027.calls).toBe(0)
    expect(attributedReport.sleeves.find((row) => row.sleeve === 'OPENING_PRE_1005')?.inference2027.costMicros).toBe(
      '105000',
    )
    expect(attributedReport.openingSubfamilies.find((row) => row.family === 'F1')?.inference2027.costMicros).toBe(
      '84000',
    )
    expect(attributedReport.openingSubfamilies.find((row) => row.family === 'F3_W1B')?.inference2027.costMicros).toBe(
      '21000',
    )
    const retireF3b = attributedReport.counterfactuals.find((row) => row.scenario === 'RETIRE_F3_W1B')!
    expect(retireF3b.excludedInferenceCalls).toBe(1)
    expect(retireF3b.deltaVsBaseline.jevInferenceCostMicros).toBe('-21000')

    // 2. When an unattributable inference call exists (no xenonTag, no eval match, no open position):
    //    - portfolio total inference cost remains complete
    //    - sleeve/subfamily/counterfactual retirement inference costs fail closed as UNATTRIBUTED_FAMILY (never $0!)
    const withUnattributable = new Map<string, readonly StudyInferenceCall[]>([
      [
        '2027-01-05',
        [
          ...(attributedCalls.get('2027-01-05') ?? []),
          {
            requestId: 'r-orphan-post-1005',
            symbol: 'QQQ',
            at: '2027-01-05T15:50:00.000Z',
            model: 'jev-1.16.0',
            purpose: 'MANAGE',
            inputTokens: '1000000',
            outputTokens: '0',
          },
        ],
      ],
    ])
    const partialReport = Result.getOrThrow(
      buildSleeveAttributionReport(studyInputFromAuditInput(auditEvidence, withUnattributable)),
    )
    expect(partialReport.unattributedInferenceCalls).toBe(1)
    expect(partialReport.totals.inference2027.complete).toBe(true)
    expect(partialReport.totals.inference2027.costMicros).toBe('147000')
    expect(partialReport.sleeves.find((row) => row.sleeve === 'MID_MORNING_P2')?.inference2027.coverageStatus).toBe(
      'UNATTRIBUTED_FAMILY',
    )
    expect(partialReport.openingSubfamilies.find((row) => row.family === 'F3_W1B')?.inference2027.costMicros).toBeNull()
    const partialRetireF3b = partialReport.counterfactuals.find((row) => row.scenario === 'RETIRE_F3_W1B')!
    expect(partialRetireF3b.inference2027.coverageStatus).toBe('UNATTRIBUTED_FAMILY')
    expect(partialRetireF3b.deltaVsBaseline.jevInferenceCostMicros).toBeNull()
    expect(partialRetireF3b.deltaVsBaseline.netAfterAll2027CostsMicros).toBeNull()
  })

  test('preserves owner entry clock for post-10:05 F1 and post-12:30 Mid-morning P2 MANAGE calls even without originatingMinute', () => {
    const baseAudit = buildLiveAuditFixture({ standaloneExit: true })
    const session = baseAudit.sessions[0]!
    // Strip originatingMinute from the F1 entry and add a Mid-morning P2 entry (10:30 ET) without originatingMinute
    // whose open position extends past 12:30 ET until 13:15 ET.
    const f1EntryWithoutMinute = {
      id: session.entries[0]!.id,
      sleeve: session.entries[0]!.sleeve,
      symbol: session.entries[0]!.symbol,
      side: session.entries[0]!.side,
      quantityAtoms: session.entries[0]!.quantityAtoms,
      signalMicros: session.entries[0]!.signalMicros,
      referenceMicros: session.entries[0]!.referenceMicros,
      holdMinutes: session.entries[0]!.holdMinutes,
      xenonTag: 'F1_DIR_SEMI' as const,
      barCloseAt: '2027-01-05T14:34:00.000Z', // 09:34 ET (< 10:05)
      decidedAt: '2027-01-05T14:34:02.000Z',
    }
    const midMorningP2Entry = {
      id: 'entry-p2-mid',
      sleeve: 'JEV_V60' as const,
      symbol: 'QQQ',
      side: OrderSide.Buy,
      quantityAtoms: sharesAtoms(100),
      signalMicros: '500000000',
      referenceMicros: '500000000',
      holdMinutes: 149,
      xenonTag: 'P2_MID_ETF' as const,
      // No originatingMinute; opened at 10:30 ET (15:30Z), held until 13:15 ET (18:15Z)
      barCloseAt: '2027-01-05T15:30:00.000Z',
      decidedAt: '2027-01-05T15:30:02.000Z',
    }

    const auditNoMinutes: LiveProfitabilityAuditInput = {
      schemaVersion: 'bayn.live-profitability-evidence.v3',
      sessions: [
        {
          ...session,
          entries: [f1EntryWithoutMinute, midMorningP2Entry],
          orders: [
            session.orders[0]!,
            session.orders[1]!,
            {
              id: 'ord-p2-entry',
              entryId: 'entry-p2-mid',
              parentId: null,
              symbol: 'QQQ',
              side: OrderSide.Buy,
              type: OrderType.Limit,
              status: OrderStatus.Filled,
              quantityAtoms: sharesAtoms(100),
              limitMicros: '500050000',
              stopMicros: null,
              exitReferenceMicros: null,
              openedAt: '2027-01-05T15:30:02.000Z',
              terminalAt: '2027-01-05T15:30:03.000Z',
              protective: false,
            },
            {
              id: 'ord-p2-exit',
              entryId: null,
              parentId: null,
              symbol: 'QQQ',
              side: OrderSide.Sell,
              type: OrderType.Market,
              status: OrderStatus.Filled,
              quantityAtoms: sharesAtoms(100),
              limitMicros: null,
              stopMicros: null,
              exitReferenceMicros: '501000000',
              openedAt: '2027-01-05T18:15:00.000Z',
              terminalAt: '2027-01-05T18:15:01.000Z',
              protective: false,
            },
          ],
          fills: [
            session.fills[0]!,
            session.fills[1]!,
            {
              id: 'fill-p2-buy',
              orderId: 'ord-p2-entry',
              symbol: 'QQQ',
              side: OrderSide.Buy,
              at: '2027-01-05T15:30:03.000Z',
              quantityAtoms: sharesAtoms(100),
              priceAtoms: priceAtoms(500),
              feeMicros: '0',
              realizedMicros: '0',
            },
            {
              id: 'fill-p2-sell',
              orderId: 'ord-p2-exit',
              symbol: 'QQQ',
              side: OrderSide.Sell,
              at: '2027-01-05T18:15:01.000Z', // 13:15 ET (>= 12:30)
              quantityAtoms: sharesAtoms(100),
              priceAtoms: priceAtoms(501),
              feeMicros: '0',
              realizedMicros: '100000000',
            },
          ],
        },
      ],
    }

    const calls = new Map<string, readonly StudyInferenceCall[]>([
      [
        '2027-01-05',
        [
          {
            // Post-10:05 (10:45 ET) MANAGE call on NVDA F1 entry WITHOUT originatingMinute -> must stay in OPENING_PRE_1005!
            requestId: 'manage-f1-no-minute',
            symbol: 'NVDA',
            at: '2027-01-05T15:45:00.000Z',
            model: 'jev-1.16.0',
            purpose: 'MANAGE',
            inputTokens: '1000000', // $0.042 = 42,000 micros
            outputTokens: '0',
          },
          {
            // Post-12:30 (13:00 ET) MANAGE call on QQQ Mid-morning P2 entry WITHOUT originatingMinute -> must stay in MID_MORNING_P2!
            requestId: 'manage-p2-mid-after-1230',
            symbol: 'QQQ',
            at: '2027-01-05T18:00:00.000Z',
            model: 'jev-1.16.0',
            purpose: 'MANAGE',
            inputTokens: '2000000', // $0.084 = 84,000 micros
            outputTokens: '0',
          },
        ],
      ],
    ])

    const report = Result.getOrThrow(buildSleeveAttributionReport(studyInputFromAuditInput(auditNoMinutes, calls)))
    expect(report.unattributedInferenceCalls).toBe(0)
    expect(report.sleeves.find((row) => row.sleeve === 'OPENING_PRE_1005')?.inference2027.costMicros).toBe('42000')
    expect(report.openingSubfamilies.find((row) => row.family === 'F1')?.inference2027.costMicros).toBe('42000')
    expect(report.sleeves.find((row) => row.sleeve === 'MID_MORNING_P2')?.inference2027.costMicros).toBe('84000')
    expect(report.sleeves.find((row) => row.sleeve === 'AFTERNOON_P2')?.inference2027.calls).toBe(0)
    expect(report.sleeves.find((row) => row.sleeve === 'UNATTRIBUTED')?.inference2027.calls).toBe(0)
  })

  test('withholds complete inference economics and all-cost net when sessions have pending unquoted inference requests', () => {
    const auditEvidence = buildLiveAuditFixture({ standaloneExit: true })
    const calls = new Map<string, readonly StudyInferenceCall[]>([
      [
        '2027-01-05',
        [
          {
            requestId: 'r-f1-entry',
            requestHash: 'req-hash-f1',
            symbol: 'NVDA',
            cycleId: 'cycle-f1',
            at: '2027-01-05T14:34:00.000Z',
            model: 'jev-1.16.0',
            purpose: 'ENTRY',
            inputTokens: '1000000',
            outputTokens: '0',
          },
        ],
      ],
    ])
    const pendingUnquoted = new Map<string, number>([['2027-01-05', 3]])

    const report = Result.getOrThrow(
      buildSleeveAttributionReport(studyInputFromAuditInput(auditEvidence, calls, pendingUnquoted)),
    )

    expect(report.inferenceCoverage).toBe('UNAVAILABLE')
    expect(report.unquotedInferenceRequests).toBe(3)
    expect(report.totals.inference2027.coverageStatus).toBe('UNAVAILABLE')
    expect(report.totals.inference2027.unavailableReason).toBe('PENDING_UNQUOTED_REQUESTS')
    expect(report.totals.inference2027.unquotedRequests).toBe(3)
    expect(report.totals.inference2027.complete).toBe(false)
    expect(report.totals.inference2027.costMicros).toBeNull()
    expect(report.totals.netAfter2027TradingFeesMicros).not.toBeNull()
    expect(report.totals.netAfterAll2027CostsMicros).toBeNull()

    for (const row of report.sleeves) {
      expect(row.inference2027.coverageStatus).toBe('UNAVAILABLE')
      expect(row.inference2027.unavailableReason).toBe('PENDING_UNQUOTED_REQUESTS')
      expect(row.netAfterAll2027CostsMicros).toBeNull()
    }
    for (const row of report.counterfactuals) {
      expect(row.inference2027.coverageStatus).toBe('UNAVAILABLE')
      expect(row.netAfterAll2027CostsMicros).toBeNull()
      expect(row.deltaVsBaseline.jevInferenceCostMicros).toBeNull()
      expect(row.deltaVsBaseline.netAfterAll2027CostsMicros).toBeNull()
    }
    expect(renderSleeveStudyMarkdown(report)).toContain('unquoted requests: 3')
  })

  test('applies FINRA $9.79 per-order TAF cap across split partial fills of one sell order', () => {
    const input: SleeveStudyInput = {
      schemaVersion: STUDY_INPUT_SCHEMA_VERSION,
      sessions: [
        {
          date: '2027-01-05',
          sessionOpenAt: '2027-01-05T14:30:00.000Z',
          entries: [
            {
              id: 'e-large-sell',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              xenonTag: 'F1_DIR_SEMI',
              originatingMinute: 4,
              entryAt: '2027-01-05T14:34:00.000Z',
              filled: true,
              fills: [
                makeFill({
                  id: 'f-part-1',
                  orderId: 'o-large-sell',
                  symbol: 'NVDA',
                  side: OrderSide.Sell,
                  at: '2027-01-05T14:34:05.000Z',
                  shares: 30_000,
                  priceUsd: 10,
                  realizedMicros: '0',
                }),
                makeFill({
                  id: 'f-part-2',
                  orderId: 'o-large-sell',
                  symbol: 'NVDA',
                  side: OrderSide.Sell,
                  at: '2027-01-05T14:34:06.000Z',
                  shares: 30_000,
                  priceUsd: 10,
                  realizedMicros: '50000000',
                }),
              ],
            },
          ],
          inferenceCalls: [],
        },
      ],
    }

    const report = Result.getOrThrow(buildSleeveAttributionReport(input))
    expect(report.totals.fees2027.tafMicros).toBe('9790000')
    expect(report.totals.fees2027.catMicros).toBe('180000')
    expect(report.totals.fees2027.secMicros).toBe('12360000')
  })

  test('fails closed on missing inference tokens without fabricating zero cost', () => {
    const fixture = buildFixtureInput()
    const withUnknownTokens: SleeveStudyInput = {
      ...fixture,
      sessions: [
        {
          ...fixture.sessions[0]!,
          inferenceCalls: [
            ...fixture.sessions[0]!.inferenceCalls,
            {
              requestId: 'req-unknown',
              at: '2027-01-05T15:45:00.000Z',
              xenonTag: 'P2_MID_ETF',
              model: 'jev-1.16.0',
              purpose: 'ENTRY',
              inputTokens: null,
              outputTokens: null,
            },
          ],
        },
      ],
    }

    const report = Result.getOrThrow(buildSleeveAttributionReport(withUnknownTokens))
    expect(report.totals.inference2027.coverageStatus).toBe('INCOMPLETE_TOKENS')
    expect(report.totals.inference2027.complete).toBe(false)
    expect(report.totals.inference2027.unpricedCalls).toBe(1)
    expect(report.totals.netAfterAll2027CostsMicros).toBeNull()
    expect(report.totals.netAfter2027TradingFeesMicros).not.toBeNull()
  })

  test('refuses --out inside the git checkout (including ..-prefixed names, live symlinks, and dangling symlinks) and writes cleanly to an explicit external path', async () => {
    expect(Result.isFailure(assertOutputPathOutsideRepo(resolve(import.meta.dir, 'should-not-write.json')))).toBe(true)
    expect(Result.isFailure(assertOutputPathOutsideRepo(resolve(import.meta.dir, '..sneaky.json')))).toBe(true)

    const tempDir = mkdtempSync(join(tmpdir(), 'bayn-p2-mid-study-test-'))
    try {
      const symlinkToRepo = join(tempDir, 'repo-link')
      symlinkSync(import.meta.dir, symlinkToRepo)
      expect(Result.isFailure(assertOutputPathOutsideRepo(join(symlinkToRepo, 'escaped.json')))).toBe(true)

      const danglingFileToRepo = join(tempDir, 'dangling-file.json')
      symlinkSync(resolve(import.meta.dir, 'does-not-exist-yet.json'), danglingFileToRepo)
      expect(Result.isFailure(assertOutputPathOutsideRepo(danglingFileToRepo))).toBe(true)

      const danglingDirToRepo = join(tempDir, 'dangling-dir')
      symlinkSync(resolve(import.meta.dir, 'nonexistent-subdir'), danglingDirToRepo)
      expect(Result.isFailure(assertOutputPathOutsideRepo(join(danglingDirToRepo, 'report.json')))).toBe(true)

      const inputPath = join(tempDir, 'input.json')
      const outPath = join(tempDir, 'report.json')
      await Bun.write(inputPath, JSON.stringify(buildFixtureInput()))

      expect(Result.isSuccess(assertOutputPathOutsideRepo(outPath))).toBe(true)
      expect(Result.isFailure(parseStudyArguments(['--input', inputPath, '--postgres']))).toBe(true)

      await Effect.runPromise(
        runSleeveStudy(['--input', inputPath, '--format', 'json', '--out', outPath]).pipe(
          // @effect-diagnostics-next-line strictEffectProvide:off -- test entry point provides local filesystem layer
          Effect.provide(NodeFileSystem.layer),
        ),
      )

      const written = JSON.parse(readFileSync(outPath, 'utf8')) as {
        readonly schemaVersion: string
        readonly totals: { readonly grossRealizedMicros: string }
      }
      expect(written.schemaVersion).toBe('bayn.p2-mid-f3-w1b-study.v1')
      expect(written.totals.grossRealizedMicros).toBe('260000000')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
