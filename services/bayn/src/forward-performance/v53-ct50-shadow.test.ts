import type { ObjectContext } from '@restatedev/restate-sdk'
import { expect, test } from 'bun:test'
import { ConfigProvider, Effect, Result } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'

import { makeStrategyProtocolHashResult } from '../contracts'
import { OrderSide, OrderStatus, OrderType } from '../execution/contracts'
import { canonicalHashV1Result } from '../hash'
import {
  candidateJevProtocolV53Identity,
  jevBehaviorHash,
  jevDocumentsByVersion,
  v48DeterministicCoreIdentity,
} from '../jev/protocol'
import type { IntradayBar, Panel } from '../strategy/deterministic-intraday-core/model'
import { scorePaperDay } from '@/tools/multi-account-daily-sleeves/paper-results'
import { makeBaynDailySleevesHandlers } from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves'
import {
  decodeAuditInput,
  type AuditFill,
  type AuditOrder,
  type AuditSession,
} from '@/tools/reports/live-profitability/evidence'
import {
  analyzeProfitability,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { measureV53Ct50Shadow } from './v53-ct50-shadow'

const date = '2026-12-14'
const account = 'paper-fixture'
const open = Date.parse(date + 'T14:30:00.000Z')
const at = (minute: number) => new Date(open + minute * 60_000).toISOString()
const { Buy, Sell } = OrderSide
const shares = (n: number) => String(n * 1_000_000_000)
const bar = (open: number, high: number, low: number, close: number): IntradayBar => ({
  open,
  high,
  low,
  close,
  vwap: close,
  volume: 500,
})

const fixture = (size = 10) => {
  const entries = [Buy, Sell].map((side) => ({
    id: side,
    symbol: side === Buy ? 'IWM' : 'NVDA',
    side,
    sleeve: 'JEV_V53' as const,
    quantityAtoms: shares(size),
    holdMinutes: 45,
    signalMicros: '100000000',
    referenceMicros: '100000000',
  }))
  const orders: AuditOrder[] = []
  const fills: AuditFill[] = []
  for (const { id, symbol, side, quantityAtoms } of entries) {
    const exitSide = side === Buy ? Sell : Buy
    const order = {
      id,
      entryId: id,
      parentId: null,
      symbol,
      side,
      quantityAtoms,
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      limitMicros: side === Buy ? '100010000' : '99990000',
      stopMicros: null,
      exitReferenceMicros: null,
      protective: false,
      openedAt: at(9),
      terminalAt: at(10.5),
    }
    const target = side === Buy ? '100200000' : '99800000'
    orders.push(order, {
      ...order,
      id: id + '-tp',
      parentId: id,
      side: exitSide,
      protective: true,
      openedAt: at(10.5),
      terminalAt: at(11.5),
      limitMicros: target,
      exitReferenceMicros: target,
    })
    const fill = {
      id: id + '-a',
      orderId: id,
      symbol,
      side,
      at: at(10).replace('.000Z', '.000000001Z'),
      quantityAtoms: shares(size / 2),
      priceAtoms: '99990000000',
      realizedMicros: '0',
      feeMicros: '0',
    }
    fills.push(
      fill,
      {
        ...fill,
        id: id + '-b',
        priceAtoms: '100010000000',
        at: side === Buy ? at(10.5) : at(10).replace('.000Z', '.000000002Z'),
      },
      {
        ...fill,
        id: id + '-out',
        orderId: id + '-tp',
        side: exitSide,
        at: at(11.5),
        quantityAtoms,
        priceAtoms: target + '000',
        realizedMicros: String(size * 200_000),
      },
    )
  }
  const rawSession: AuditSession = {
    date,
    asOf: at(410),
    dayStartAt: date + 'T05:00:00.000Z',
    calendar: { openAt: at(0), closeAt: at(390) },
    expectedSession: null,
    openingEquityMicros: '100000000000',
    openingPositions: [],
    positionMarks: [],
    reconciliation: {
      at: at(405),
      positionsAt: at(404),
      exact: true,
      coversActivity: true,
      positionCount: 0,
      positions: [],
    },
    entries,
    orders,
    fills,
    market: { bars: [], quotes: [] },
    controller: [
      { id: 'pass', at: at(10), noAdmissibleCut: false, closeMarketDataUnavailable: false, closeWindowExpired: false },
    ],
    missingFillEvents: 0,
    unverifiedDecisions: 0,
    postedFeeDebitMicros: '60000',
    pendingFees: 0,
  }
  const input = Result.getOrThrow(
    decodeAuditInput({ schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [rawSession] }),
  )
  const episodes: ClosedEpisode[] = []
  const { evidence } = analyzeProfitability(input, (episode) => episodes.push(episode)).sessions[0]!
  const session = { ...rawSession, flatToFlat: true, evidence }
  const clocks = {
    strategyProtocol: candidateJevProtocolV53Identity.protocolHash,
    nextOpen: '2026-12-15T14:30:00.000Z',
    decisions: new Map(entries.map(({ id }) => [String(id), at(9)])),
    available: new Map(fills.map((fill) => [fill.id, fill.at])),
    v53ExitPlans: new Map(
      entries.map(({ id, symbol, side }) => [
        String(id),
        {
          symbol,
          decisionHash: (side === Buy ? 'a' : 'b').repeat(64),
          stopPriceMicros: side === Buy ? '99500000' : '100500000',
          profitLimitPriceMicros: side === Buy ? '100200000' : '99800000',
        },
      ]),
    ),
  }
  const before = Array.from({ length: 10 }, () => null)
  const panel = {
    IWM: [
      ...before,
      bar(100, 110, 99.9, 109),
      bar(100, 106, 99.9, 100.4),
      bar(100.4, 101.05, 99.9, 101),
      bar(100.8, 150, 100.49, 142),
    ],
    NVDA: [
      ...before,
      bar(100, 100.1, 90, 91),
      bar(100, 100.1, 95, 99.6),
      bar(99.6, 100.1, 98.95, 99),
      bar(99.6, 100, 90, 91),
    ],
  }
  const replay = async (bars: Panel = panel) => {
    const measured = await Effect.runPromise(
      measureV53Ct50Shadow(account, session, episodes, clocks, () => Effect.succeed(bars)),
    )
    if (measured === null) throw new Error('Expected a v53 shadow')
    return measured
  }
  return { session, input, episodes, panel, clocks, replay }
}

test('replays identical v53 fills to the first causal CT50 exit, not the observed target or a wick', async () => {
  const { replay, panel } = fixture()
  const result = await replay()
  expect(result).toMatchObject({
    mode: 'shadow',
    status: 'MEASURED',
    gaps: [],
    policy: {
      id: 'v53-CT50',
      controlProtocol: candidateJevProtocolV53Identity.protocolHash,
      exitSlippageBps: 2,
      exitPolicy: {
        ratchet: { kind: 'CLOSE_TRAIL_BPS', triggerBps: 50, trailBps: 50 },
        targetExtensionMultiplierBps: null,
        maximumHoldingMinutes: 385,
        flattenBeforeCloseMinutes: 5,
      },
    },
    paired: {
      v53GrossPnlMicros: '4000000',
      ct50GrossPnlMicros: '8499820',
      grossPnlDeltaMicros: '4499820',
      v53ModeledFeesMicros: '60000',
      ct50ModeledFeesMicros: '60000',
      netPnlDeltaMicros: '4499820',
    },
  })
  expect(result.episodes).toHaveLength(2)
  expect(result.episodes[0]).toMatchObject({
    symbol: 'IWM',
    side: 'LONG',
    quantityAtoms: shares(10),
    entryPriceMicros: '100000000',
    entryBarMinute: 11,
    v53: { exitAt: at(11.5), grossPnlMicros: '2000000' },
    ct50: {
      exitBarAt: at(13),
      exitAt: null,
      exitMinute: 13,
      reason: 'TRAIL_STOP',
      completedBarMfeMicros: '6000000',
      closeMfeMicros: '1000000',
      finalStopPriceMicros: '100490000',
      rawExitPriceMicros: '100490000',
      slippedExitPriceMicros: '100469902',
      grossPnlMicros: '4699020',
    },
    grossPnlDeltaMicros: '2699020',
  })
  expect(result.episodes[1]).toMatchObject({
    symbol: 'NVDA',
    side: 'SHORT',
    quantityAtoms: shares(10),
    entryPriceMicros: '100000000',
    entryBarMinute: 11,
    ct50: {
      exitBarAt: at(13),
      exitAt: at(13),
      reason: 'TRAIL_STOP_GAP',
      completedBarMfeMicros: '5000000',
      closeMfeMicros: '1000000',
      finalStopPriceMicros: '99500000',
      rawExitPriceMicros: '99600000',
      slippedExitPriceMicros: '99619920',
      grossPnlMicros: '3800800',
    },
    grossPnlDeltaMicros: '1800800',
  })
  const { contentHash, ...material } = result
  expect(Result.getOrThrow(canonicalHashV1Result(JSON.parse(JSON.stringify(material))))).toBe(contentHash)
  expect(await replay({ ...panel, IWM: [...panel.IWM, bar(100, 999, 1, 200), null] })).toEqual(result)
})

test('holds below 50 bp and rounds away from the close at every cent remainder of the 1/200 trail', async () => {
  const { panel, replay } = fixture()
  // On a $100 entry, one cent is one bp. The next bar trades through either stop without a gap.
  for (let bp = 49; bp < 250; bp++) {
    const long = 10_000 + bp
    const short = 10_000 - bp
    panel.IWM[12] = bar(100.4, long / 100, 99.9, long / 100)
    panel.NVDA[12] = bar(99.6, 100.1, short / 100, short / 100)
    panel.IWM[13] = bar(long / 100, long / 100, 99, 100)
    panel.NVDA[13] = bar(short / 100, 101, short / 100, 100)
    const { episodes } = await replay()
    expect(episodes.map(({ ct50 }) => ct50.finalStopPriceMicros)).toEqual([
      String((bp < 50 ? 9_950 : Math.floor((long * 199) / 200)) * 10_000),
      String((bp < 50 ? 10_050 : Math.ceil((short * 201) / 200)) * 10_000),
    ])
  }
})

test('an opening gap can lose to v53 and both arms reprice the session fees', async () => {
  const { panel, replay } = fixture(100)
  panel.IWM[13] = bar(90, 96, 89, 95)
  const result = await replay()
  expect(result.episodes[0]?.ct50).toMatchObject({
    reason: 'TRAIL_STOP_GAP',
    exitAt: at(13),
    slippedExitPriceMicros: '89982000',
    grossPnlMicros: '-1001800000',
  })
  // $20,020 vs $18,998.20 sold. SEC rounds up to $0.42 / $0.40; CAT adds $0.01 each.
  expect(result.paired).toEqual({
    v53GrossPnlMicros: '40000000',
    ct50GrossPnlMicros: '-963792000',
    grossPnlDeltaMicros: '-1003792000',
    v53ModeledFeesMicros: '430000',
    ct50ModeledFeesMicros: '410000',
    netPnlDeltaMicros: '-1003772000',
  })
})

test('replaces the sum of ledger-rounded fills, not the rounded sum of a split exit', async () => {
  const { input, panel, clocks } = fixture(2)
  const source = input.sessions[0]!
  // Two one-share fills at $100.2000005 each post $100.200001 per fill.
  const fills = source.fills.flatMap((fill) =>
    fill.id !== Buy + '-out'
      ? [fill]
      : ['one', 'two'].map((id) => ({
          ...fill,
          id,
          priceAtoms: '100200000500',
          quantityAtoms: shares(1),
          realizedMicros: '200001',
        })),
  )
  const session = { ...source, fills }
  const episodes: ClosedEpisode[] = []
  const { evidence } = analyzeProfitability({ ...input, sessions: [session] }, (episode) => episodes.push(episode))
    .sessions[0]!
  const available = new Map(fills.map((fill) => [fill.id, fill.at]))
  const result = await Effect.runPromise(
    measureV53Ct50Shadow(account, { ...session, evidence, flatToFlat: true }, episodes, { ...clocks, available }, () =>
      Effect.succeed(panel),
    ),
  )
  expect(result?.gaps).toEqual([])
  expect(result?.episodes[0]).toMatchObject({
    v53: { grossPnlMicros: '400002' },
    ct50: { grossPnlMicros: '939804' },
    grossPnlDeltaMicros: '539802',
  })
})

test('only the continuous prefix up to the exit matters, including fractional positive volume', async () => {
  const { panel, replay } = fixture()
  const last = panel.IWM[13]!
  panel.IWM[13] = { ...last, volume: 2.5 }
  const complete = await replay()
  expect(complete.status).toBe('MEASURED')
  panel.IWM.push({ ...last, volume: 0 })
  expect(await replay()).toEqual(complete)
  panel.IWM[11] = { ...last, volume: 0 }
  expect((await replay()).gaps).toEqual([{ entryId: Buy, reason: 'INVALID_BAR' }])
})

test.each([390, 210])('holds uncapped past 45 minutes until the %i-minute session flatten', async (minutes) => {
  const { session, episodes, clocks } = fixture()
  const day = { ...session, calendar: { openAt: at(0), closeAt: at(minutes) } }
  const deadline = minutes - 5
  const tape = (price: number) =>
    Array.from({ length: minutes }, (_, i) =>
      i >= deadline ? bar(100, 500, 1, 400) : i <= 10 ? bar(100, 100, 100, 100) : bar(price, price, price, price),
    )
  const result = await Effect.runPromise(
    measureV53Ct50Shadow(account, day, episodes, clocks, () => Effect.succeed({ IWM: tape(101), NVDA: tape(99) })),
  )
  expect(result?.episodes).toHaveLength(2)
  for (const { ct50 } of result!.episodes) {
    expect(ct50).toMatchObject({
      reason: 'SESSION_FLATTEN',
      exitMinute: deadline - 1,
      exitBarAt: at(deadline - 1),
      exitAt: at(deadline),
      closeMfeMicros: '1000000',
      completedBarMfeMicros: '1000000',
    })
  }
})

test('does not invent a stop order, bridge a missing bar, or aggregate a partial match', async () => {
  const { clocks, replay, panel } = fixture()
  panel.IWM[12] = null
  const gap = await replay()
  expect(gap.episodes.map((row) => row.symbol)).toEqual(['NVDA'])
  expect(gap).toMatchObject({ status: 'INCOMPLETE', paired: null, gaps: [{ entryId: Buy, reason: 'UNRESOLVED_EXIT' }] })
  panel.IWM[10] = bar(100, 102, 99.5, 101)
  expect((await replay()).gaps).toEqual([{ entryId: Buy, reason: 'AMBIGUOUS_ENTRY_STOP' }])
  clocks.v53ExitPlans.delete(Buy)
  clocks.available.delete(Sell + '-a')
  expect((await replay()).gaps).toEqual([
    { entryId: Buy, reason: 'UNMATCHED_ENTRY' },
    { entryId: Sell, reason: 'UNVERIFIED_FILL' },
  ])
})

test('a ledger result that does not reconcile to the paired cash flows blocks the comparison', async () => {
  const { session, episodes, clocks, panel } = fixture()
  const broken = episodes.map((episode) => ({
    ...episode,
    exited: episode.exited.map((fill) => ({ ...fill, realizedMicros: '1' })),
  }))
  const replay = await Effect.runPromise(
    measureV53Ct50Shadow(account, session, broken, clocks, () => Effect.succeed(panel)),
  )
  expect(replay?.paired).toBeNull()
  expect(replay?.gaps).toEqual([
    { entryId: Buy, reason: 'CONTROL_PNL_MISMATCH' },
    { entryId: Sell, reason: 'CONTROL_PNL_MISMATCH' },
  ])
})

test('limits market reads to complete post-close v53 cohorts and never scores an empty session as flat P&L', async () => {
  const { session, episodes, clocks } = fixture()
  const unexpected = () => Effect.die('Ineligible session read bars')
  for (const strategyProtocol of [null, 'c26a9e552267c4461ba84dbe2f6839d4b808ee271b39f20b5b1ca93adc06f6dd']) {
    expect(
      await Effect.runPromise(
        measureV53Ct50Shadow(account, session, episodes, { ...clocks, strategyProtocol }, unexpected),
      ),
    ).toBeNull()
  }
  const empty = await Effect.runPromise(
    measureV53Ct50Shadow(account, { ...session, fills: [] }, [], clocks, unexpected),
  )
  expect(empty).toMatchObject({ status: 'NO_FILLS', paired: null, episodes: [] })
  const repeated = episodes.map((episode) => ({ ...episode, entry: { ...episode.entry, id: 'same' } }))
  const duplicate = await Effect.runPromise(measureV53Ct50Shadow(account, session, repeated, clocks, unexpected))
  expect(duplicate?.status).toBe('INCOMPLETE')
  for (const bad of [
    { ...session, asOf: at(389) },
    { ...session, flatToFlat: false },
    ...[
      { unverifiedDecisions: 1 },
      { missingFillEvents: 1 },
      { unresolvedOrders: 1 },
      { reconciliationExact: false },
    ].map((gap) => ({ ...session, evidence: { ...session.evidence, ...gap } })),
    { ...session, entries: [{ sleeve: 'JEV_V52' }] },
    { ...session, fills: session.fills.slice(1) },
  ]) {
    const result = await Effect.runPromise(measureV53Ct50Shadow(account, bad, episodes, clocks, unexpected))
    expect(result).toMatchObject({ status: 'INCOMPLETE', paired: null, episodes: [] })
  }
})

test('the scheduled daily refresh retains CT50 by session without changing the PAPER result or submitting', async () => {
  const { input, clocks, panel, replay } = fixture()
  const scheduledFor = '2026-12-15T01:20:00.000Z'
  const lastRunAt = '2026-12-15T01:20:20.000Z'
  const dueAt = '2026-12-15T10:20:00.000Z'
  const bars = Object.fromEntries(
    Object.entries(panel).map(([symbol, rows]) => [
      symbol,
      rows.flatMap((b, i) =>
        b === null ? [] : [{ t: at(i), o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, vw: b.vwap }],
      ),
    ]),
  )
  const score = (allowBars: boolean, source = input) =>
    Effect.runPromise(
      scorePaperDay(
        { sessionDate: date },
        {
          input: source,
          clocks,
          daily: { intradayAccountId: account, date, strategyProtocol: clocks.strategyProtocol },
          overnightCash: { reconciledAt: dueAt, cashMicros: '100003940000' },
          executionQuality: {
            windowSessions: 30,
            fillSlippage: [],
            orderChurn: [],
            windowFilledIntents: { overall: 0, byStrategySymbol: [] },
          },
        },
      ).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            BAYN_MACRO_CORE_ALPACA_KEY_ID: 'fixture',
            BAYN_MACRO_CORE_ALPACA_SECRET_KEY: 'fixture',
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request, url) => {
            expect(request.method).toBe('GET')
            const response =
              allowBars && url.pathname === '/v2/stocks/bars'
                ? Response.json({ bars, feed: 'iex', adjustment: 'raw', next_page_token: null })
                : new Response(null, { status: 403 })
            return Effect.succeed(HttpClientResponse.fromWeb(request, response))
          }),
        ),
      ),
    )
  const state = new Map<string, unknown>(
    Object.entries({
      lastScheduledRun: scheduledFor,
      lastRunAt,
      scorecardRefresh: { scheduledFor, lastRunAt, dueAt, completedAt: null, error: null },
    }),
  )
  const ctx = {
    key: 'daily',
    date: { now: async () => Date.parse(dueAt) },
    request: () => ({ attemptCompletedSignal: new AbortController().signal }),
    get: async (key: string) => state.get(key) ?? null,
    set: (key: string, value: unknown) => state.set(key, JSON.parse(JSON.stringify(value))),
    run: async <T>(_name: string, action: () => Promise<T>) => action(),
  } as unknown as ObjectContext
  const noOrders = async (): Promise<never> => {
    throw new Error('Unexpected order path')
  }
  const ops = { plan: noOrders, verifyWindow: noOrders, submitOrder: noOrders, observeExecution: noOrders }
  const handlers = makeBaynDailySleevesHandlers({
    sourceRevision: 'a'.repeat(40),
    canary: ops,
    v3: ops,
    runCore: noOrders,
    runScorecard: async (receipts) => {
      expect(receipts.sessionDate).toBe(date)
      return { ok: true, ranAt: dueAt, ...(await score(true)) }
    },
  })
  const refresh = () => handlers.refreshScorecard(ctx, { scheduledFor: dueAt })
  expect(await refresh()).toEqual({ skipped: false, sessionDate: date, error: null })
  expect(await refresh()).toEqual({ skipped: true })

  const unavailable = await score(false)
  expect(state.get('latestScorecard')).toMatchObject({ scorecard: unavailable.scorecard })
  state.delete('latestScorecard')
  const stored = await handlers.intradayResult(ctx, { session: date })
  expect(stored?.netRealizedMicros).toBe('3940000')
  expect(stored).toEqual({ ...unavailable.intraday, v53Ct50Shadow: await replay() })
  expect(unavailable.intraday.v53Ct50Shadow).toMatchObject({
    status: 'INCOMPLETE',
    gaps: [{ entryId: null, reason: 'BARS_UNAVAILABLE' }],
    paired: null,
  })
  expect(await handlers.intradayResult(ctx, { session: '2026-12-15' })).toBeNull()

  // The inventory is flat, but the closing fill no longer resolves to a verified broker order.
  const session = input.sessions[0]!
  const unbound = await score(true, { ...input, sessions: [{ ...session, orders: session.orders.slice(0, -1) }] })
  expect(unbound.intraday.evidence.unresolvedFills).toBe(1)
  expect(unbound.intraday.v53Ct50Shadow).toMatchObject({
    status: 'INCOMPLETE',
    gaps: [{ entryId: null, reason: 'INCOMPLETE_V53_SESSION' }],
    paired: null,
  })
})

test('v44 through v53 keep their pinned strategy hashes after CT50 evaluation', async () => {
  expect((await fixture().replay()).status).toBe('MEASURED')
  // Compiled from 9e0a7570c0c2bd0dc61ba2ec95d21f59449480b0. v48 has its own deterministic behavior.
  const pins = [
    'a6b1d3f53ffefeb407e82c2821c7843f4ff0c952ff66ebf714d30aa24f6257f1',
    '462f3486a769f1cc5bfe17f8bde9f81c61213aee24ff4bf0230c56160ccf6dde',
    'd066459dba810cb630f2dc5047a2130775a44662a1f8c989ac7edad60a3f6adb',
    '97a75374f8c33e8f88b69c4cec89a3e1d2dbb046d4cb6f653c7b09da66e9a8b6',
    'ae63fab8fe201e1d46558505faed97cd00e13bcc380ed7c28e414fd8fbf0bf7a',
    '25b8842766f47968a77b9780804f9510c7c7ff6d68fde885d990a862806897cd',
    '3d74ade257f5ee40ffbea5eabb2559542e103fa9c7c868e238dac7ff399bd62a',
    'e4fab8ad4eb2409bad9b248c1e45aba822d0c60b37bf4a9cc8d2bdc7cf4c317b',
    'e89d7028e0fc7f0e3f74a488cfef458eeee297ad69e933336d772ba031c11f40',
    'c4451738ace3d10ad9b2a0a9def5de5b5672f3f4cf37c81abaf18e9c99c4f3a1',
  ]
  for (const [index, version] of ([44, 45, 46, 47, 48, 49, 50, 51, 52, 53] as const).entries()) {
    const parameterSchemaVersion = `bayn.jev.protocol.v${version}` as const
    const parameterHash = Result.getOrThrow(canonicalHashV1Result(jevDocumentsByVersion[parameterSchemaVersion]))
    const behaviorHash = version === 48 ? v48DeterministicCoreIdentity.behaviorHash : jevBehaviorHash
    expect(
      Result.getOrThrow(
        makeStrategyProtocolHashResult({ name: 'jev', parameterHash, behaviorHash, parameterSchemaVersion }),
      ),
    ).toBe(pins[index])
  }
})
