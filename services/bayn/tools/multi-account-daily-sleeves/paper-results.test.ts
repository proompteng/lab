import { describe, expect, test } from 'bun:test'
import { ConfigProvider, Effect, Layer, Result } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'

import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import { JevExitReason } from '@/src/jev/exit'
import { currentEquityMarketProfile as market } from '@/src/jev/markets'
import { candidateJevProtocolV60OrderFlowIdentity } from '@/src/jev/protocol'
import { decodeAuditInput } from '@/tools/reports/live-profitability/evidence'
import { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { renderAuditMarkdown } from '@/tools/reports/live-profitability/render'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
import { buildScorecard, Gate, renderScorecardMarkdown } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'

import { GainQuoteError, type GainQuote } from './gain-quotes'
import { scorePaperDay } from './paper-results'
import { paperSettlementFailure } from './settled-paper'

const sessionDate = '2026-12-28'
const openAt = `${sessionDate}T14:30:00.000Z`
const closeAt = `${sessionDate}T21:00:00.000Z`
const asOf = '2026-12-29T10:20:00.000Z'
const entryFillAt = `${sessionDate}T15:00:00.000Z`
const exitRequestAt = `${sessionDate}T15:01:00.000Z`
const stopCanceledAt = `${sessionDate}T15:01:01.000Z`
const ordersObservedAt = `${sessionDate}T15:01:02.000Z`
const planObservedAt = `${sessionDate}T15:01:03.000Z`
const intentCreatedAt = `${sessionDate}T15:01:04.000Z`
const submitStartedAt = `${sessionDate}T15:01:05.000Z`
const exitFillAt = `${sessionDate}T15:01:06.000Z`
const fillObservedAt = `${sessionDate}T15:01:07.000Z`
const fillAvailableAt = `${sessionDate}T15:01:08.000Z`
const accountId = '11111111-1234-4234-8123-000000000001'
const strategyProtocol = jevPrograms.JEV_V59.strategyProtocol

const makeV59Day = (overrides?: {
  readonly pendingFees?: number
  readonly postedFeeDebitMicros?: string
  readonly overnightCashMicros?: string | null
  readonly positionMarks?: readonly {
    readonly symbol: string
    readonly at: string
    readonly quantityAtoms: string
    readonly priceMicros: string
  }[]
}) => {
  const input = Result.getOrThrow(
    decodeAuditInput({
      schemaVersion: 'bayn.live-profitability-evidence.v3',
      sessions: [
        {
          date: sessionDate,
          dayStartAt: `${sessionDate}T05:00:00.000Z`,
          asOf,
          calendar: { openAt, closeAt },
          expectedSession: null,
          openingEquityMicros: '100000000000',
          openingPositions: [],
          positionMarks: overrides?.positionMarks ?? [
            {
              symbol: 'NVDA',
              at: `${sessionDate}T15:00:30.000Z`,
              quantityAtoms: '2000000000',
              priceMicros: '102000000',
            },
          ],
          reconciliation: {
            at: asOf,
            positionsAt: asOf,
            exact: true,
            coversActivity: true,
            positionCount: 0,
            positions: [],
          },
          entries: [
            {
              id: 'entry-1',
              sleeve: 'JEV_V59',
              symbol: 'NVDA',
              side: OrderSide.Buy,
              quantityAtoms: '2000000000',
              signalMicros: '99500000',
              referenceMicros: '100000000',
              holdMinutes: 149,
              xenonTag: 'P2_MID_SEMI',
            },
          ],
          orders: [
            {
              id: 'order-entry-1',
              entryId: 'entry-1',
              parentId: null,
              symbol: 'NVDA',
              side: OrderSide.Buy,
              type: OrderType.Limit,
              status: OrderStatus.Filled,
              quantityAtoms: '2000000000',
              limitMicros: '100500000',
              stopMicros: null,
              exitReferenceMicros: null,
              openedAt: `${sessionDate}T14:59:58.000Z`,
              terminalAt: entryFillAt,
              submitStartedAt: `${sessionDate}T14:59:58.500Z`,
              brokerAckAt: `${sessionDate}T14:59:59.000Z`,
              protective: false,
            },
            {
              id: 'order-stop-1',
              entryId: 'entry-1',
              parentId: 'order-entry-1',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              type: OrderType.StopLimit,
              status: OrderStatus.Canceled,
              quantityAtoms: '2000000000',
              limitMicros: '98000000',
              stopMicros: '98500000',
              exitReferenceMicros: null,
              openedAt: entryFillAt,
              terminalAt: stopCanceledAt,
              protective: true,
            },
            {
              id: 'order-tp-1',
              entryId: 'entry-1',
              parentId: 'order-entry-1',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              type: OrderType.Limit,
              status: OrderStatus.Canceled,
              quantityAtoms: '2000000000',
              limitMicros: '105000000',
              stopMicros: null,
              exitReferenceMicros: null,
              openedAt: entryFillAt,
              terminalAt: stopCanceledAt,
              protective: true,
            },
            {
              id: 'order-close-1',
              entryId: 'entry-1',
              parentId: null,
              symbol: 'NVDA',
              side: OrderSide.Sell,
              type: OrderType.Limit,
              status: OrderStatus.Filled,
              quantityAtoms: '2000000000',
              limitMicros: '101000000',
              stopMicros: null,
              exitReferenceMicros: null,
              openedAt: intentCreatedAt,
              terminalAt: exitFillAt,
              submitStartedAt,
              protective: false,
            },
          ],
          fills: [
            {
              id: 'fill-entry-1',
              orderId: 'order-entry-1',
              symbol: 'NVDA',
              side: OrderSide.Buy,
              at: entryFillAt,
              quantityAtoms: '2000000000',
              priceAtoms: '100000000000',
              feeMicros: '50000',
              realizedMicros: '0',
            },
            {
              id: 'fill-close-1',
              orderId: 'order-close-1',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              at: exitFillAt,
              quantityAtoms: '2000000000',
              priceAtoms: '101000000000',
              feeMicros: '50000',
              realizedMicros: '2000000',
            },
          ],
          controller: [
            {
              id: 'pass-1',
              at: `${sessionDate}T15:00:30.000Z`,
              noAdmissibleCut: false,
              closeMarketDataUnavailable: false,
              closeWindowExpired: false,
            },
          ],
          market: { bars: [], quotes: [] },
          postedFeeDebitMicros: overrides?.postedFeeDebitMicros ?? '25000',
          pendingFees: overrides?.pendingFees ?? 0,
          missingFillEvents: 0,
          unverifiedDecisions: 0,
          strategyProtocolHashes: [strategyProtocol],
        },
      ],
    }),
  )

  const cashMicros = overrides?.overnightCashMicros === undefined ? '100001875000' : overrides.overnightCashMicros

  return {
    input,
    executionQuality: {
      windowSessions: 30,
      fillSlippage: [],
      orderChurn: [],
      postedFees: [],
      windowFilledIntents: { overall: 1, byStrategySymbol: [] },
    },
    overnightCash: cashMicros === null ? null : { reconciledAt: asOf, cashMicros },
    clocks: {
      decisions: new Map<string, string>(),
      entryBindings: new Map<string, string>(),
      nextOpen: '2026-12-29T14:30:00.000Z',
      strategyProtocol,
      available: new Map<string, string | null>([
        ['fill-entry-1', entryFillAt],
        ['fill-close-1', fillAvailableAt],
      ]),
      exitTiming: {
        releases: new Map([
          [
            'order-close-1',
            {
              entryId: 'entry-1',
              parentId: 'order-entry-1',
              exitRequestedAt: exitRequestAt,
              triggerReason: JevExitReason.ProfitTarget,
              ordersObservedAt,
              planObservedAt,
              intentCreatedAt,
              maximumHoldDueAt: `${sessionDate}T17:29:00.000Z`,
            },
          ],
        ]),
        fillObserved: new Map([['fill-close-1', fillObservedAt]]),
        canceledObserved: new Map([
          ['order-stop-1', ordersObservedAt],
          ['order-tp-1', ordersObservedAt],
        ]),
      },
    },
    daily: { intradayAccountId: accountId, date: sessionDate, strategyProtocol },
  }
}

const makeRebuyDay = (conflictingExit = false) => {
  const day = makeV59Day({ overnightCashMicros: '99999775000', positionMarks: [] })
  const session = day.input.sessions[0]!
  const v60 = jevPrograms.JEV_V60.strategyProtocol
  const first = { strategyProtocol: v60, admissionMode: 'VETO_ONLY', riskMultiplier: 1, observedRanking: false }
  const second = { strategyProtocol: v60, admissionMode: 'CONVICTION', riskMultiplier: 3, observedRanking: true }
  const at = (time: string) => `${sessionDate}T${time}.000Z`
  const entry = { ...session.entries[0]!, sleeve: 'JEV_V60' }
  const buy = session.orders[0]!
  const sell = session.orders[3]!
  const buyFill = session.fills[0]!
  const sellFill = session.fills[1]!
  const input = Result.getOrThrow(
    decodeAuditInput({
      ...day.input,
      sessions: [
        {
          ...session,
          strategyProtocolHashes: [v60],
          lastCashFeePostedAt: '2026-12-29T09:40:34.104Z',
          entries: [
            {
              ...entry,
              xenonTag: 'F3_W1A_L',
              quantityAtoms: '3000000000',
              holdMinutes: 119,
              barCloseAt: at('14:32:00'),
              originatingMinute: 1,
              xenonPolicy: first,
            },
            { ...entry, id: 'entry-2', barCloseAt: at('16:01:00'), originatingMinute: 90, xenonPolicy: second },
          ],
          orders: [
            {
              ...buy,
              quantityAtoms: '3000000000',
              status: OrderStatus.Canceled,
              openedAt: at('14:32:01'),
              terminalAt: at('14:32:07'),
              submitStartedAt: null,
              brokerAckAt: null,
            },
            sell,
            {
              ...buy,
              id: 'buy-2',
              entryId: 'entry-2',
              openedAt: at('16:01:01'),
              terminalAt: at('16:01:02'),
              submitStartedAt: null,
              brokerAckAt: null,
            },
            {
              ...sell,
              id: 'exit-2',
              entryId: conflictingExit ? 'entry-1' : 'entry-2',
              openedAt: at('16:10:01'),
              terminalAt: at('16:10:02'),
              limitMicros: '99000000',
              submitStartedAt: null,
              brokerAckAt: null,
            },
          ],
          fills: [
            ...['14:32:02', '14:32:04'].map((time, i) => ({
              ...buyFill,
              id: 'opening-' + i,
              at: at(time),
              quantityAtoms: '1000000000',
              feeMicros: '25000',
            })),
            ...['15:01:05', '15:01:06'].map((time, i) => ({
              ...sellFill,
              id: 'reduce-' + i,
              at: at(time),
              quantityAtoms: '1000000000',
              feeMicros: '25000',
              realizedMicros: '1000000',
            })),
            { ...buyFill, id: 'rebuy', orderId: 'buy-2', at: at('16:01:02') },
            {
              ...sellFill,
              id: 'close',
              orderId: 'exit-2',
              at: at('16:10:02'),
              priceAtoms: '99000000000',
              realizedMicros: '-2000000',
            },
          ].reverse(),
        },
      ],
    }),
  )
  return { ...day, input, daily: { ...day.daily, strategyProtocol: v60 }, clocks: undefined }
}

const scoreWithoutBroker = (day: Parameters<typeof scorePaperDay>[1]) =>
  Effect.runPromise(
    scorePaperDay({ sessionDate }, day, { gainQuotes: () => Effect.succeed([]) }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die('unexpected broker request')),
      ),
    ),
  )

const sampleGainQuotes: readonly GainQuote[] = [
  {
    entryId: 'entry-1',
    tickAt: `${sessionDate}T15:00:09.000Z`,
    eventAt: `${sessionDate}T15:00:08.900Z`,
    ingestedAt: `${sessionDate}T15:00:08.950Z`,
    priceMicros: '101500000',
    displayedShares: 4,
    stillDisplayed: true,
  },
  {
    entryId: 'entry-1',
    tickAt: `${sessionDate}T15:00:30.000Z`,
    eventAt: `${sessionDate}T15:00:29.900Z`,
    ingestedAt: `${sessionDate}T15:00:29.950Z`,
    priceMicros: '102000000',
    displayedShares: 4,
    stillDisplayed: true,
  },
]

const forbiddenResultKeys = ['reentryDay', 'pressureDay', 'v4ShadowDay', 'xenonShadowDay'] as const
const forbiddenIntradayKeys = [
  'sip',
  'sipBars',
  'sipShadow',
  'closedDay',
  'v53Ct50Shadow',
  'openingObserve',
  'rollingXenonCostShadow',
  'rollingClusterShadow',
  'evidenceDriftShadow',
  'xenonParityShadow',
  'selfLearningFeedback',
  'shadowCompoundingSession',
] as const

describe('scorePaperDay', () => {
  test('reconciles partial fills and a same-session V60 rebuy by originating basket and recorded policy', async () => {
    const { intraday, scorecard } = await scoreWithoutBroker(makeRebuyDay())
    const v60 = jevPrograms.JEV_V60.strategyProtocol
    expect(intraday).toMatchObject({
      strategyProtocolHashes: [v60],
      entries: 2,
      fills: 6,
      realizedMicros: '0',
      directFeesMicros: '200000',
      unallocatedPostedFeesMicros: '25000',
      netRealizedMicros: '-225000',
      feeSettlementStatus: 'SETTLED_POSTED_FEES',
      lastCashFeePostedAt: '2026-12-29T09:40:34.104Z',
      positionGains: {
        strategyProtocol: v60,
        positions: [{ actualGrossMicros: '2000000' }, { actualGrossMicros: '-2000000' }],
      },
    })
    expect(paperSettlementFailure(intraday)).toBeNull()
    const trading = scorecard.sessions[0]!.trading!
    expect(trading.byBasket).toMatchObject([
      {
        family: 'F3_W1A',
        originatingMinute: 1,
        entryKind: 'FIRST_ENTRY',
        tags: ['F3_W1A_L'],
        entries: 1,
        filledEntries: 1,
        partiallyFilledEntries: 1,
        fills: 4,
        grossRealizedMicros: '2000000',
        directFeesMicros: '100000',
        afterDirectFeesMicros: '1900000',
      },
      {
        family: 'P2_MID',
        originatingMinute: 90,
        entryKind: 'SAME_SIDE_REENTRY',
        tags: ['P2_MID_SEMI'],
        entries: 1,
        filledEntries: 1,
        partiallyFilledEntries: 0,
        fills: 2,
        grossRealizedMicros: '-2000000',
        directFeesMicros: '100000',
        afterDirectFeesMicros: '-2100000',
      },
    ])
    expect(trading.byPolicy).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          policy: { strategyProtocol: v60, admissionMode: 'VETO_ONLY', riskMultiplier: 1, observedRanking: false },
          fills: 4,
          afterDirectFeesMicros: '1900000',
        }),
        expect.objectContaining({
          policy: { strategyProtocol: v60, admissionMode: 'CONVICTION', riskMultiplier: 3, observedRanking: true },
          fills: 2,
          afterDirectFeesMicros: '-2100000',
        }),
      ]),
    )
    expect(intraday.byBasket).toEqual(trading.byBasket)
    expect(intraday.byPolicy).toEqual(trading.byPolicy)
    for (const rows of [trading.byBasket!, trading.byPolicy!]) {
      expect(
        rows.reduce((sum, row) => sum + BigInt(row.afterDirectFeesMicros!), 0n) -
          BigInt(intraday.unallocatedPostedFeesMicros),
      ).toBe(-225000n)
      for (const row of rows) expect(row).not.toHaveProperty('netRealizedMicros')
    }
    const md = renderScorecardMarkdown(scorecard)
    expect(md).toContain('SAME_SIDE_REENTRY')
    expect(md).toContain('CONVICTION / 3x / observed')
    expect(md).toContain('F3_W1A')
  })

  test('a late partial entry fill while still long does not create a rebuy or lose the earlier exit', async () => {
    const day = makeRebuyDay()
    const session = day.input.sessions[0]!
    const late = `${sessionDate}T15:01:05.500Z`
    const orders = session.orders.map((order) =>
      order.id === 'order-entry-1' ? { ...order, terminalAt: late } : order,
    )
    const fills = session.fills.map((fill) => {
      if (fill.id === 'opening-0') return { ...fill, quantityAtoms: '1500000000' }
      if (fill.id === 'opening-1') return { ...fill, quantityAtoms: '500000000', at: late }
      return fill
    })
    const { intraday } = await scoreWithoutBroker({
      ...day,
      input: { ...day.input, sessions: [{ ...session, orders, fills }] },
    })
    expect(intraday.byBasket).toMatchObject([
      { entryKind: 'FIRST_ENTRY', entries: 1, fills: 4, afterDirectFeesMicros: '1900000' },
      { entryKind: 'SAME_SIDE_REENTRY', entries: 1, fills: 2, afterDirectFeesMicros: '-2100000' },
    ])
    expect(intraday.netRealizedMicros).toBe('-225000')
  })

  test('binds a protective child through its own OCO parent, not a previous trade in the symbol', async () => {
    const day = makeRebuyDay()
    const session = day.input.sessions[0]!
    const exit = session.orders.at(-1)!
    for (const entryId of ['entry-2', 'entry-1']) {
      const orders = [
        ...session.orders.slice(0, -1),
        { ...exit, id: 'oco', entryId, protective: true, status: OrderStatus.Canceled },
        { ...exit, parentId: 'oco', protective: true },
      ]
      const { intraday } = await scoreWithoutBroker({
        ...day,
        input: { ...day.input, sessions: [{ ...session, orders }] },
      })
      expect(intraday.netRealizedMicros).toBe(entryId === 'entry-2' ? '-225000' : null)
    }
  })

  test('withholds net for a substituted policy or double-counted basket in a retained receipt', () => {
    const { input, daily } = makeRebuyDay()
    const audit = analyzeProfitability(input)
    const session = audit.sessions[0]!
    const attribution = session.xenonAttribution!
    const [first, second] = attribution.byBasket
    for (const byBasket of [
      [first!, second!, first!],
      [first!, { ...second!, policy: { ...second!.policy!, strategyProtocol } }],
      [first!, { ...second!, policy: first!.policy }],
      [first!, { ...second!, afterDirectFeesMicros: '0' }],
    ]) {
      const changed = { ...session, xenonAttribution: { ...attribution, byBasket } }
      const card = Result.getOrThrow(buildScorecard({ intraday: [{ ...audit, sessions: [changed] }] }, daily))
      expect(card.QUALIFICATION_GATE).toBe(Gate.Fail)
      expect(card.sessions[0]?.netMicros).toBeNull()
      expect(card.protocolCohorts?.[0]?.settledSessions).toBe(0)
    }
  })

  test('does not give a rebuy credit for a close bound to the prior entry', async () => {
    const { intraday, scorecard } = await scoreWithoutBroker(makeRebuyDay(true))
    expect(scorecard.QUALIFICATION_GATE).toBe(Gate.Fail)
    expect(intraday.netRealizedMicros).toBeNull()
    expect(intraday.bySleeve).toContainEqual(
      expect.objectContaining({ sleeve: 'UNATTRIBUTED', fills: 2, realizedMicros: '-2000000' }),
    )
    expect(intraday.byBasket).toContainEqual(
      expect.objectContaining({ family: 'UNATTRIBUTED', fills: 2, grossRealizedMicros: '-2000000', policy: null }),
    )
  })

  test('binds a verified zero-trade day without inventing a fee, fill or policy', async () => {
    const day = makeV59Day({ postedFeeDebitMicros: '0', overnightCashMicros: '100000000000', positionMarks: [] })
    const session = day.input.sessions[0]!
    const { scorecard, intraday } = await scoreWithoutBroker({
      ...day,
      input: { ...day.input, sessions: [{ ...session, entries: [], orders: [], fills: [] }] },
    })
    expect(intraday).toMatchObject({
      entries: 0,
      fills: 0,
      strategyProtocolHashes: [strategyProtocol],
      netRealizedMicros: '0',
      feeSettlementStatus: 'SETTLED_NO_POSTED_FEES',
      byBasket: [],
      byPolicy: [],
      positionGains: { status: 'NO_FILLS' },
    })
    expect(paperSettlementFailure(intraday)).toBeNull()
    expect(scorecard.protocolCohorts).toMatchObject([
      { strategyProtocol, sessions: 1, zeroFillSessions: 1, settledSessions: 1, netRealizedMicros: '0' },
    ])
  })

  test('keeps the evening PAPER result provisional before fee activities arrive and while any are pending', async () => {
    for (const [postedFeeDebitMicros, pendingFees, feeSettlementStatus] of [
      ['0', 0, 'AWAITING_POSTING'],
      ['10000', 1, 'PENDING'],
    ] as const) {
      // Even a cash snapshot matching the booked result so far cannot prove fees have all posted.
      const day = makeV59Day({
        postedFeeDebitMicros,
        pendingFees,
        overnightCashMicros: (100002000000n - BigInt(postedFeeDebitMicros)).toString(),
      })
      const source = day.input.sessions[0]!
      const input = {
        ...day.input,
        sessions: [{ ...source, fills: source.fills.map((fill) => ({ ...fill, feeMicros: '0' })) }],
      }
      const { scorecard, intraday } = await scoreWithoutBroker({ ...day, input })
      expect(renderAuditMarkdown(analyzeProfitability(input))).toContain(`provisional (${feeSettlementStatus})`)
      expect(intraday.netRealizedMicros).toBeNull()
      expect(intraday).toMatchObject({
        realizedMicros: '2000000',
        directFeesMicros: '0',
        unallocatedPostedFeesMicros: postedFeeDebitMicros,
        feeSettlementStatus,
        strategyProtocolHashes: [strategyProtocol],
        extraCostSensitivity: { breakEvenBpsPerSide: null, netAfterOneBpPerSideMicros: null },
      })
      expect(scorecard.sessions[0]).toMatchObject({ netMicros: null, trading: { feeSettlementStatus } })
      expect(scorecard.intraday.cumulativeNetMicros).toBeNull()
      expect(paperSettlementFailure(intraday)).not.toBeNull()
    }
  })

  test('scores actual PAPER ledger, fees, positionGains, and exitTiming with zero broker HTTP calls or counterfactual outputs', async () => {
    const receivedEpisodes: string[] = []
    const day = makeV59Day()
    const result = await Effect.runPromise(
      scorePaperDay({ sessionDate }, day, {
        gainQuotes: (episodes) => {
          for (const ep of episodes) receivedEpisodes.push(ep.entry.id)
          return Effect.succeed(sampleGainQuotes)
        },
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die('unexpected broker request')),
        ),
      ),
    )

    expect(receivedEpisodes).toEqual(['entry-1'])
    for (const key of forbiddenResultKeys) expect(result).not.toHaveProperty(key)
    for (const key of forbiddenIntradayKeys) expect(result.intraday).not.toHaveProperty(key)

    expect(result.scorecard.schemaVersion).toBe('bayn.multi-horizon-scorecard.v1')
    expect(result.scorecard.QUALIFICATION_GATE).toBe(Gate.Incomplete)
    expect(result.scorecard.sessions).toHaveLength(1)
    expect(result.scorecard.executionQuality).toBeDefined()

    expect(result.intraday).toMatchObject({
      date: sessionDate,
      asOf,
      overnightCash: { reconciledAt: asOf, cashMicros: '100001875000' },
      flatToFlat: true,
      alerts: [],
      entries: 1,
      fills: 2,
      realizedMicros: '2000000',
      directFeesMicros: '100000',
      feeSettlementStatus: 'SETTLED_POSTED_FEES',
      strategyProtocolHashes: [strategyProtocol],
      netRealizedMicros: '1875000',
      tradedNotionalMicros: '402000000',
      unallocatedPostedFeesMicros: '25000',
      bySleeve: [
        {
          sleeve: 'JEV_V59',
          entries: 1,
          fills: 2,
          realizedMicros: '2000000',
          directFeesMicros: '100000',
          afterDirectFeesMicros: '1900000',
          tradedNotionalMicros: '402000000',
        },
      ],
    })
    expect(result.intraday.positionGains).toMatchObject({
      status: 'OBSERVED',
      missing: 0,
      jointExposure: { status: 'NO_OVERLAP' },
    })
    const firstPosition =
      result.intraday.positionGains !== undefined && 'positions' in result.intraday.positionGains
        ? result.intraday.positionGains.positions[0]
        : undefined
    expect(firstPosition).toBeDefined()
    expect(firstPosition).not.toHaveProperty('profitLock')
    expect(firstPosition?.peak?.grossMicros).toBe('4000000')
    expect(firstPosition?.exitTiming).toMatchObject({
      status: 'OBSERVED',
      closeReason: 'PROTECTION_RELEASED',
      triggerReason: JevExitReason.ProfitTarget,
      exitRequestedAt: exitRequestAt,
      submittedAt: submitStartedAt,
      firstFillAt: exitFillAt,
    })

    expect(paperSettlementFailure(result.intraday)).toBeNull()
    expect(
      paperSettlementFailure({
        ...result.intraday,
        evidence: { ...result.intraday.evidence, pendingFees: 0, feeSettlementStatus: 'UNVERIFIED_FEES' },
      }),
    ).toBe('Cash fees cannot be verified for the trading date')
    for (const feeSettlementStatus of ['PENDING', 'AWAITING_POSTING'] as const) {
      expect(
        paperSettlementFailure({
          ...result.intraday,
          evidence: { ...result.intraday.evidence, pendingFees: 0, feeSettlementStatus },
        }),
      ).toBe('Cash fees are still pending')
    }
    expect(
      paperSettlementFailure({
        ...result.intraday,
        evidence: { ...result.intraday.evidence, feeSettlementStatus: 'UNSETTLED_EOD' },
      }),
    ).toBe('Incomplete intraday ledger')
    expect(
      paperSettlementFailure({
        ...result.intraday,
        evidence: { ...result.intraday.evidence, pendingFees: 1 },
      }),
    ).toBe('Cash fees are still pending')
    expect(
      paperSettlementFailure({
        ...result.intraday,
        overnightCash: { cashMicros: '100001874999' },
      }),
    ).toBe('Overnight broker cash does not match intraday net')
  })

  test('degrades ClickHouse quote failure gracefully while preserving scorecard and Postgres exitTiming', async () => {
    const day = makeV59Day()
    const result = await Effect.runPromise(
      scorePaperDay({ sessionDate }, day, {
        gainQuotes: () => Effect.fail(new GainQuoteError({ reason: 'archive' })),
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die('unexpected broker request')),
        ),
      ),
    )

    expect(result.scorecard.schemaVersion).toBe('bayn.multi-horizon-scorecard.v1')
    expect(result.intraday.netRealizedMicros).toBe('1875000')
    expect(result.intraday.positionGains).toMatchObject({
      status: 'UNAVAILABLE',
      reason: 'archive',
    })
    const firstPosition =
      result.intraday.positionGains !== undefined && 'positions' in result.intraday.positionGains
        ? result.intraday.positionGains.positions[0]
        : undefined
    expect(firstPosition?.exitTiming).toMatchObject({
      status: 'OBSERVED',
      closeReason: 'PROTECTION_RELEASED',
    })
  })

  test('wires default readGainQuotes to BAYN_GAIN_CLICKHOUSE_* with zero Alpaca config', async () => {
    const requestedUrls: string[] = []
    const requestedHeaders: Record<string, string | null>[] = []
    const mockFetch = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : null
        const url = request !== null ? request.url : String(input)
        const headers = new Headers(request?.headers ?? init?.headers)
        requestedUrls.push(url)
        requestedHeaders.push({
          user: headers.get('x-clickhouse-user'),
          key: headers.get('x-clickhouse-key'),
        })
        const row = JSON.stringify({
          provider: 'alpaca',
          feed: 'iex',
          delay_class: 'real_time_exchange_only',
          source_topic: market.sourceTopics.quotes,
          universe_id: market.universeId,
          universe_symbol_hash: market.universeSymbolHash,
          symbol: 'NVDA',
          schema_version: 1,
          event_at: `${sessionDate}T15:00:08.900Z`,
          ingested_at: `${sessionDate}T15:00:08.950Z`,
          bid_price: 101.5,
          ask_price: 101.6,
          bid_size: 4,
          ask_size: 4,
          exchange: [101.5, 101.6, 4, 4],
        })
        return Promise.resolve(new Response(`${row}\n`, { status: 200 }))
      },
      { preconnect: fetch.preconnect },
    )

    const result = await Effect.runPromise(
      scorePaperDay({ sessionDate }, makeV59Day()).pipe(
        Effect.provideService(FetchHttpClient.Fetch, mockFetch),
        // @effect-diagnostics-next-line strictEffectProvide:off -- supply synthetic ClickHouse reader transport and config
        Effect.provide(
          Layer.mergeAll(
            FetchHttpClient.layer,
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                BAYN_GAIN_CLICKHOUSE_URL: 'http://clickhouse.test:8123',
                BAYN_GAIN_CLICKHOUSE_USERNAME: 'reader',
                BAYN_GAIN_CLICKHOUSE_PASSWORD: 'test-only-password',
              }),
            ),
          ),
        ),
      ),
    )

    expect(requestedUrls).toHaveLength(1)
    expect(requestedUrls[0]).toStartWith('http://clickhouse.test:8123')
    expect(requestedHeaders).toEqual([{ user: 'reader', key: 'test-only-password' }])
    expect(result.intraday.positionGains).toMatchObject({ status: 'OBSERVED', missing: 0 })
  })

  test('scores order-flow V60 with real fees and identical fill economics independent of policy flags', async () => {
    const flowHash = candidateJevProtocolV60OrderFlowIdentity.protocolHash
    const makeFlowDay = (riskMultiplier: 1 | 3, observedRanking: boolean) => {
      const base = makeRebuyDay()
      const session = base.input.sessions[0]!
      const input = Result.getOrThrow(
        decodeAuditInput({
          ...base.input,
          sessions: [
            {
              ...session,
              strategyProtocolHashes: [flowHash],
              entries: session.entries.map((entry) => ({
                ...entry,
                xenonPolicy: {
                  strategyProtocol: flowHash,
                  admissionMode:
                    entry.xenonTag?.startsWith('P2_MID') === true ? ('CONVICTION' as const) : ('VETO_ONLY' as const),
                  riskMultiplier,
                  observedRanking,
                },
              })),
            },
          ],
        }),
      )
      return { ...base, input, daily: { ...base.daily, strategyProtocol: flowHash }, clocks: undefined }
    }

    const baseResult = await scoreWithoutBroker(makeFlowDay(1, false))
    const scaledResult = await scoreWithoutBroker(makeFlowDay(3, true))

    for (const { intraday, scorecard } of [baseResult, scaledResult]) {
      expect(intraday).toMatchObject({
        strategyProtocolHashes: [flowHash],
        entries: 2,
        fills: 6,
        realizedMicros: '0',
        directFeesMicros: '200000',
        unallocatedPostedFeesMicros: '25000',
        netRealizedMicros: '-225000',
        feeSettlementStatus: 'SETTLED_POSTED_FEES',
        positionGains: {
          strategyProtocol: flowHash,
          positions: [{ actualGrossMicros: '2000000' }, { actualGrossMicros: '-2000000' }],
        },
      })
      expect(paperSettlementFailure(intraday)).toBeNull()
      expect(scorecard.intraday.slippage).toMatchObject({ cohort: 'JEV_V60', strategyProtocol: flowHash })
      expect(scorecard.protocolCohorts).toHaveLength(1)
      expect(scorecard.protocolCohorts?.[0]).toMatchObject({
        cohort: 'JEV_V60',
        strategyProtocol: flowHash,
        grossRealizedMicros: '0',
        feesMicros: '225000',
        netRealizedMicros: '-225000',
      })
    }
    expect(scaledResult.intraday.netRealizedMicros).toBe(baseResult.intraday.netRealizedMicros)
    expect(scaledResult.intraday.directFeesMicros).toBe(baseResult.intraday.directFeesMicros)
    expect(scaledResult.intraday.tradedNotionalMicros).toBe(baseResult.intraday.tradedNotionalMicros)
  })

  test('accepts legitimately shortened V60 holdclock horizon for both V60 protocol hashes in scorePaperDay', async () => {
    const v60Hash = jevPrograms.JEV_V60.strategyProtocol
    const flowHash = candidateJevProtocolV60OrderFlowIdentity.protocolHash
    for (const protocolHash of [v60Hash, flowHash] as const) {
      const base = makeRebuyDay()
      const session = base.input.sessions[0]!
      const input = Result.getOrThrow(
        decodeAuditInput({
          ...base.input,
          sessions: [
            {
              ...session,
              strategyProtocolHashes: [protocolHash],
              entries: session.entries.map((entry) =>
                entry.id === 'entry-2'
                  ? {
                      ...entry,
                      xenonTag: 'P2_MID_SEMI' as const,
                      holdMinutes: 89,
                      barCloseAt: `${sessionDate}T18:31:00.000Z`,
                      originatingMinute: 240,
                      xenonPolicy: {
                        strategyProtocol: protocolHash,
                        admissionMode: 'CONVICTION' as const,
                        riskMultiplier: 3 as const,
                        observedRanking: false,
                      },
                    }
                  : {
                      ...entry,
                      xenonPolicy: {
                        strategyProtocol: protocolHash,
                        admissionMode: 'VETO_ONLY' as const,
                        riskMultiplier: 1 as const,
                        observedRanking: false,
                      },
                    },
              ),
            },
          ],
        }),
      )
      const { intraday, scorecard } = await scoreWithoutBroker({
        ...base,
        input,
        daily: { ...base.daily, strategyProtocol: protocolHash },
        clocks: undefined,
      })
      expect(scorecard.QUALIFICATION_GATE).toBe(Gate.Incomplete)
      expect(scorecard.sessions[0]?.critical).toEqual([])
      expect(intraday.netRealizedMicros).toBe('-225000')
      expect(paperSettlementFailure(intraday)).toBeNull()
    }
  })

  test('fails closed on mismatched session date', async () => {
    const failure = await Effect.runPromise(
      scorePaperDay({ sessionDate: '2026-12-29' }, makeV59Day(), {
        gainQuotes: () => Effect.die('should not query ClickHouse on session mismatch'),
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die('unexpected HTTP request')),
        ),
        Effect.result,
      ),
    )

    expect(Result.isFailure(failure)).toBe(true)
    if (Result.isFailure(failure)) {
      expect(failure.failure._tag).toBe('ScorecardError')
      expect(failure.failure.message).toBe('Intraday audit does not match scheduled session')
    }
  })
})
