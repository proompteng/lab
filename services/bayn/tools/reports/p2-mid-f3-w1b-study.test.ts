import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { NodeFileSystem } from '@effect/platform-node'
import { Effect, Result } from 'effect'

import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import { quantityScale } from '@/src/quantity'
import {
  assertOutputPathOutsideRepo,
  buildSleeveAttributionReport,
  classifyEntrySleeve,
  newYorkMinuteOfDay,
  parseStudyArguments,
  renderSleeveStudyJson,
  renderSleeveStudyMarkdown,
  runSleeveStudy,
  STUDY_INPUT_SCHEMA_VERSION,
  type SleeveStudyInput,
  type StudyFill,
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

describe('#17886 2027-cost sleeve attribution study', () => {
  test('classifies DST-aware ET boundaries accurately (10:05 ET and 12:30 ET)', () => {
    // EDT (UTC-4) on 2026-10-15: 10:04 ET = 14:04Z, 10:05 ET = 14:05Z, 12:29 ET = 16:29Z, 12:30 ET = 16:30Z
    expect(newYorkMinuteOfDay('2026-10-15T14:04:00.000Z')).toBe(604)
    expect(newYorkMinuteOfDay('2026-10-15T14:05:00.000Z')).toBe(605)
    expect(newYorkMinuteOfDay('2026-10-15T16:29:00.000Z')).toBe(749)
    expect(newYorkMinuteOfDay('2026-10-15T16:30:00.000Z')).toBe(750)

    // EST (UTC-5) on 2027-01-05: 10:04 ET = 15:04Z, 10:05 ET = 15:05Z, 12:30 ET = 17:30Z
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

    // Byte-identical determinism
    expect(reportA.reportHash).toBe(reportB.reportHash)
    expect(renderSleeveStudyJson(reportA)).toBe(renderSleeveStudyJson(reportB))

    // Exact 2027 fee basis
    expect(reportA.feeBasis.tafSellPerShareMicros).toBe('195')
    expect(reportA.feeBasis.tafMaximumPerOrderMicros).toBe('9790000')
    expect(reportA.feeBasis.secSellBps).toBe(0.206)
    expect(reportA.feeBasis.catPerShareMicros).toBe('3')
    expect(reportA.feeBasis.jevInputMicrosPerMillionTokens).toBe('42000')
    expect(reportA.feeBasis.jevOutputMicrosPerMillionTokens).toBe('0')

    // Sleeve attribution gross P&L conservation: Opening (+200 + 100 - 50 = +250), Mid-morning P2 (-80), Afternoon P2 (+90) => Total +260
    const bySleeve = new Map(reportA.sleeves.map((row) => [row.sleeve, row]))
    expect(bySleeve.get('OPENING_PRE_1005')?.grossRealizedMicros).toBe('250000000')
    expect(bySleeve.get('MID_MORNING_P2')?.grossRealizedMicros).toBe('-80000000')
    expect(bySleeve.get('AFTERNOON_P2')?.grossRealizedMicros).toBe('90000000')
    expect(bySleeve.get('UNATTRIBUTED')?.grossRealizedMicros).toBe('0')
    expect(reportA.totals.grossRealizedMicros).toBe('260000000')

    // Exact 2027 Jev inference cost ($0.042/M): 4.5M total input tokens => 189,000 micros ($0.189)
    expect(bySleeve.get('OPENING_PRE_1005')?.inference2027.costMicros).toBe('63000')
    expect(bySleeve.get('MID_MORNING_P2')?.inference2027.costMicros).toBe('84000')
    expect(bySleeve.get('AFTERNOON_P2')?.inference2027.costMicros).toBe('42000')
    expect(reportA.totals.inference2027.costMicros).toBe('189000')
    expect(reportA.totals.inference2027.costPicoUsd).toBe('189000000000')

    // Opening sub-families: F1 (+200), F3_W1A (+100), F3_W1B (-50)
    const bySubfamily = new Map(reportA.openingSubfamilies.map((row) => [row.family, row]))
    expect(bySubfamily.get('F1')?.grossRealizedMicros).toBe('200000000')
    expect(bySubfamily.get('F3_W1A')?.grossRealizedMicros).toBe('100000000')
    expect(bySubfamily.get('F3_W1B')?.grossRealizedMicros).toBe('-50000000')

    // Counterfactual retirements improve net when retiring losing sleeves (MID_MORNING_P2 -$80 and F3_W1B -$50)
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
                // Two 30,000-share partial fills on the SAME orderId (60,000 shares total).
                // Uncapped TAF would be 60,000 * $0.000195 = $11.70; per-order FINRA cap is $9.79 (9,790,000 micros).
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
    // CAT: 60,000 shares * 3 micros/sh = 180,000 micros ($0.18)
    expect(report.totals.fees2027.catMicros).toBe('180000')
    // SEC: $600,000 sell notional * 0.206 bps = $12.36 (12,360,000 micros)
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
    expect(report.totals.inference2027.complete).toBe(false)
    expect(report.totals.inference2027.unpricedCalls).toBe(1)
    expect(report.totals.netAfterAll2027CostsMicros).toBeNull()
    expect(report.totals.netAfter2027TradingFeesMicros).not.toBeNull()
  })

  test('normalizes Bayn live-profitability evidence (v3) including parent-child exit fill attribution', () => {
    const auditEvidence = {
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
          ],
          orders: [
            {
              id: 'ord-parent',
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
              id: 'ord-exit',
              entryId: null,
              parentId: 'ord-parent',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              type: OrderType.Market,
              status: OrderStatus.Filled,
              quantityAtoms: sharesAtoms(100),
              limitMicros: null,
              stopMicros: null,
              exitReferenceMicros: '101000000',
              openedAt: '2027-01-05T16:33:00.000Z',
              terminalAt: '2027-01-05T16:33:01.000Z',
              protective: false,
            },
          ],
          fills: [
            {
              id: 'fill-buy',
              orderId: 'ord-parent',
              symbol: 'NVDA',
              side: OrderSide.Buy,
              at: '2027-01-05T14:34:03.000Z',
              quantityAtoms: sharesAtoms(100),
              priceAtoms: priceAtoms(100),
              feeMicros: '0',
              realizedMicros: '0',
            },
            {
              id: 'fill-sell',
              orderId: 'ord-exit',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              at: '2027-01-05T16:33:01.000Z',
              quantityAtoms: sharesAtoms(100),
              priceAtoms: priceAtoms(101),
              feeMicros: '0',
              realizedMicros: '100000000',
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
    }

    const report = Result.getOrThrow(buildSleeveAttributionReport(auditEvidence))
    expect(report.totals.grossRealizedMicros).toBe('100000000')
    expect(report.sleeves.find((row) => row.sleeve === 'OPENING_PRE_1005')?.fills).toBe(2)
    expect(report.sleeves.find((row) => row.sleeve === 'UNATTRIBUTED')?.fills).toBe(0)
  })

  test('refuses --out inside the git checkout (including ..-prefixed names and symlinks) and writes cleanly to an explicit external path', async () => {
    const insideRepo = assertOutputPathOutsideRepo(resolve(import.meta.dir, 'should-not-write.json'))
    expect(Result.isFailure(insideRepo)).toBe(true)
    const dotDotInsideRepo = assertOutputPathOutsideRepo(resolve(import.meta.dir, '..sneaky.json'))
    expect(Result.isFailure(dotDotInsideRepo)).toBe(true)

    const tempDir = mkdtempSync(join(tmpdir(), 'bayn-p2-mid-study-test-'))
    try {
      const symlinkToRepo = join(tempDir, 'repo-link')
      symlinkSync(import.meta.dir, symlinkToRepo)
      expect(Result.isFailure(assertOutputPathOutsideRepo(join(symlinkToRepo, 'escaped.json')))).toBe(true)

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
